/**
 * Pi 接続ブリッジ（スマホのブラウザ → ブリッジ → pi --mode rpc）。
 *
 * - セッションごとに pi --mode rpc の子プロセスを1つ保持する（上限あり、アイドルが続いたら終了）。
 *   作業フォルダは固定、PI_MEMORY_DIR は固定ストアを渡し、記憶拡張（src/extension.ts）を読み込ませる。
 * - ブリッジ自身はストアを読み書きしない。記憶への書き込みはすべて pi 経由。
 * - API はすべて共有トークン（Authorization: Bearer）で守る。静的ファイル（アプリの外枠）だけはトークンなしで返す。
 * - イベントは SSE で中継する。SSE も fetch で読む前提なので、同じヘッダーで認証できる（Cookie は使わない）。
 * - 公開は tailnet 内だけ（tailscale serve で HTTPS 化）。待ち受けは既定で 127.0.0.1。
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type BufferedEvent, PiSession } from "./pi-session.ts";
import { listReview, markReview, parseMarkRequest, ReviewError } from "./review-api.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 1_000_000;
const HEARTBEAT_MS = 15_000;
const MODELS_CACHE_MS = 5 * 60_000;

export interface BridgeConfig {
  token: string;
  host: string;
  port: number;
  /** pi の作業フォルダ（固定） */
  cwd: string;
  /** 記憶の固定ストア */
  memoryDir: string;
  /** pi の起動コマンド（引数を含む。テストでは模擬 pi に差し替える） */
  piCommand: string[];
  /** 記憶拡張のパス */
  extension: string;
  maxSessions: number;
  idleMs: number;
  /** セッション作成時に使うモデル（"provider/modelId"。未指定なら pi の既定） */
  defaultModel?: string;
  webDir: string;
  /** pi の子プロセスに渡す環境変数（既定は process.env） */
  env?: NodeJS.ProcessEnv;
}

/** 環境変数から設定を作る。トークンが無い・短すぎるときは例外。 */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const token = env.PI_BRIDGE_TOKEN?.trim() ?? "";
  if (token.length < 24) throw new Error("PI_BRIDGE_TOKEN（24文字以上）を env ファイルで設定してください");
  const memoryDir = env.PI_MEMORY_DIR?.trim();
  if (!memoryDir) throw new Error("PI_MEMORY_DIR（固定ストア）を設定してください");
  const raw = env.PI_BRIDGE_PI_COMMAND?.trim();
  return {
    token,
    host: env.PI_BRIDGE_HOST?.trim() || "127.0.0.1",
    port: Number(env.PI_BRIDGE_PORT ?? 8787),
    cwd: env.PI_BRIDGE_CWD?.trim() || join(homedir(), "pi-work"),
    memoryDir,
    piCommand: raw ? (raw.startsWith("[") ? JSON.parse(raw) : raw.split(/\s+/)) : ["pi"],
    extension: env.PI_BRIDGE_EXTENSION?.trim() || resolve(HERE, "..", "src", "extension.ts"),
    maxSessions: Number(env.PI_BRIDGE_MAX_SESSIONS ?? 3),
    idleMs: Number(env.PI_BRIDGE_IDLE_MINUTES ?? 30) * 60_000,
    defaultModel: env.PI_BRIDGE_MODEL?.trim() || undefined,
    webDir: env.PI_BRIDGE_WEB_DIR?.trim() || join(HERE, "web"),
    env,
  };
}

/** 拡張コマンドの prompt で、response を待つ時間（これを過ぎたら「実行中」として受理を返す）。 */
const COMMAND_PROMPT_WAIT_MS = 1_500;
/** 拡張コマンドの response を待ち続ける上限（確認ダイアログが放置されてもよいよう長く取る）。 */
const COMMAND_PROMPT_TIMEOUT_MS = 24 * 60 * 60_000;

/** HTTP エラー（ステータスつき）。 */
class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const NAME_MAX = 40;
const AUTO_NAME_HEAD = 20;

/** 自動の名前：「月/日 最初の発言の冒頭」（handover：日付＋最初の発言の冒頭）。 */
export function autoName(message: string, now = new Date()): string {
  const first = message.trim().split("\n")[0].trim();
  const head = [...first].length > AUTO_NAME_HEAD ? `${[...first].slice(0, AUTO_NAME_HEAD).join("")}…` : first;
  return `${now.getMonth() + 1}/${now.getDate()} ${head}`;
}

/** 名前の検査（空白を詰め、長すぎれば切る）。 */
function cleanName(v: unknown): string {
  const n = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!n) throw new HttpError(400, "name が必要です");
  return [...n].slice(0, NAME_MAX).join("");
}

const sha = (s: string) => createHash("sha256").update(s).digest();

/** IPv4 射影（::ffff:a.b.c.d）を外したアドレス。 */
function plainAddress(addr: string | undefined): string {
  return (addr ?? "").replace(/^::ffff:/i, "");
}

/** localhost か。 */
function isLoopback(addr: string): boolean {
  return addr === "::1" || /^127\./.test(addr);
}

/** tailnet のアドレスか（IPv4 は 100.64.0.0/10、IPv6 は fd7a:115c:a1e0::/48）。 */
export function isTailnet(addr: string): boolean {
  const m = /^100\.(\d+)\./.exec(addr);
  if (m) return Number(m[1]) >= 64 && Number(m[1]) <= 127;
  return /^fd7a:115c:a1e0:/i.test(addr);
}

/**
 * 受け付ける接続か。localhost どうし（tailscale serve 経由を含む）、または tailnet から tailscale の IP 宛ての接続だけを通す。
 * LAN や docker のネットワークからの接続は、待ち受けを全インターフェイスにしてもここで断る（トークンの照合より前）。
 */
export function allowedPeer(remote: string | undefined, local: string | undefined): boolean {
  const r = plainAddress(remote);
  const l = plainAddress(local);
  if (isLoopback(r) && isLoopback(l)) return true;
  return isTailnet(r) && isTailnet(l);
}

/** 共有トークンの照合（長さの違いも時間差に出ないよう、ハッシュどうしを比べる）。 */
export function tokenMatches(expected: string, header: string | undefined): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!m) return false;
  return timingSafeEqual(sha(expected), sha(m[1].trim()));
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

export interface Bridge {
  server: Server;
  sessions: Map<string, PiSession>;
  /** 待ち受けを始める（port 0 なら空きポート）。実際のポートを返す */
  listen(): Promise<number>;
  close(): Promise<void>;
}

export function createBridge(config: BridgeConfig): Bridge {
  const sessions = new Map<string, PiSession>();
  let modelsCache: { at: number; models: unknown[] } | undefined;
  let piVersion: string | undefined;

  const piArgs = (extra: string[] = []) => [...config.piCommand, "--mode", "rpc", "-e", config.extension, ...extra];
  const piEnv = (): NodeJS.ProcessEnv => ({ ...(config.env ?? process.env), PI_MEMORY_DIR: config.memoryDir });

  function version(): string {
    if (piVersion) return piVersion;
    const [cmd, ...args] = config.piCommand;
    const r = spawnSync(cmd, [...args, "--version"], { encoding: "utf8", env: piEnv(), timeout: 10_000 });
    piVersion = (r.stdout || r.stderr || "").trim().split("\n")[0] || "不明";
    return piVersion;
  }

  function getSession(id: string): PiSession {
    const s = sessions.get(id);
    if (!s) throw new HttpError(404, `セッションがありません: ${id}`);
    if (s.status === "exited") throw new HttpError(410, "セッションは終了しています");
    return s;
  }

  function summary(s: PiSession) {
    return {
      id: s.id,
      name: s.name ?? null,
      status: s.status,
      streaming: s.streaming,
      createdAt: s.createdAt.toISOString(),
      lastActivity: new Date(s.lastActivity).toISOString(),
      clients: s.listenerCount("event"),
      ...(s.exitInfo ? { exit: s.exitInfo } : {}),
    };
  }

  async function createSession(body: Record<string, unknown>) {
    for (const [id, s] of sessions) if (s.status === "exited") sessions.delete(id);
    if (sessions.size >= config.maxSessions) {
      throw new HttpError(429, `同時セッションは ${config.maxSessions} つまでです。不要なセッションを終了してください`);
    }
    if (!existsSync(config.cwd)) mkdirSync(config.cwd, { recursive: true });
    const id = randomUUID();
    const s = new PiSession({ id, argv: piArgs(), cwd: config.cwd, env: piEnv() });
    sessions.set(id, s);
    s.on("exit", (code, signal) => console.error(`[bridge] セッション ${id} の pi が終了しました（${code ?? signal}）`));
    try {
      await s.start();
      const model = typeof body.model === "string" && body.model ? body.model : config.defaultModel;
      if (model) await setModel(s, model);
      if (body.name !== undefined) await setName(s, cleanName(body.name));
      const state = await s.command({ type: "get_state" });
      console.error(`[bridge] セッション ${id} を作成しました`);
      return { ...summary(s), state };
    } catch (e) {
      sessions.delete(id);
      await s.close(2_000).catch(() => undefined);
      throw new HttpError(502, (e as Error).message);
    }
  }

  /** セッションに名前を付ける（pi のセッションファイルにも残す）。 */
  async function setName(s: PiSession, name: string): Promise<void> {
    await s.command({ type: "set_session_name", name });
    s.name = name;
  }

  /** "provider/modelId" か { provider, modelId } でモデルを切り替える。 */
  async function setModel(s: PiSession, spec: unknown): Promise<unknown> {
    let provider: string | undefined;
    let modelId: string | undefined;
    if (typeof spec === "string") {
      const at = spec.indexOf("/");
      if (at > 0) [provider, modelId] = [spec.slice(0, at), spec.slice(at + 1)];
    } else if (spec && typeof spec === "object") {
      ({ provider, modelId } = spec as { provider?: string; modelId?: string });
    }
    if (!provider || !modelId) throw new HttpError(400, "model は provider/modelId の形で指定してください");
    return s.command({ type: "set_model", provider, modelId });
  }

  async function listModels(): Promise<unknown[]> {
    if (modelsCache && Date.now() - modelsCache.at < MODELS_CACHE_MS) return modelsCache.models;
    const live = [...sessions.values()].find((s) => s.status === "ready");
    let data: { models?: unknown[] };
    if (live) {
      data = (await live.command({ type: "get_available_models" })) as { models?: unknown[] };
    } else {
      // セッションが無いときは、記録を残さない一時的な pi で一覧だけ取る
      const probe = new PiSession({ id: "models-probe", argv: piArgs(["--no-session"]), cwd: config.cwd, env: piEnv() });
      if (!existsSync(config.cwd)) mkdirSync(config.cwd, { recursive: true });
      try {
        await probe.start();
        data = (await probe.command({ type: "get_available_models" })) as { models?: unknown[] };
      } finally {
        await probe.close(2_000).catch(() => undefined);
      }
    }
    const models = (data.models ?? []).map((m) => {
      const x = m as Record<string, unknown>;
      return { provider: x.provider, id: x.id, name: x.name ?? x.id, contextWindow: x.contextWindow };
    });
    modelsCache = { at: Date.now(), models };
    return models;
  }

  /** SSE：再接続（since）で取りこぼしが無ければ続きだけ、あればスナップショットと実行中の run を流し直す。 */
  async function streamEvents(req: IncomingMessage, res: ServerResponse, s: PiSession, since: number | undefined) {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const send = (e: BufferedEvent) => res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e.data)}\n\n`);
    const sendNamed = (name: string, data: unknown) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);

    let replay = since !== undefined ? s.eventsSince(since) : undefined;
    if (!replay) {
      // 初回接続、または保持範囲を超える取りこぼし：現在の状態から作り直してもらう
      const [state, messages] = await Promise.all([s.command({ type: "get_state" }), s.command({ type: "get_messages" })]);
      sendNamed("snapshot", {
        seq: s.seq,
        state,
        messages: (messages as { messages?: unknown[] }).messages ?? [],
        dialogs: [...s.pendingDialogs.values()],
        streaming: s.streaming,
      });
      replay = s.currentRunEvents();
    }
    // ここから購読までは同期的に進むので、その間にイベントが割り込むことはない
    let last = 0;
    for (const e of replay) {
      send(e);
      last = e.seq;
    }
    last = Math.max(last, s.seq);
    const onEvent = (e: BufferedEvent) => {
      if (e.seq > last) send(e);
    };
    s.on("event", onEvent);
    const beat = setInterval(() => res.write(": ping\n\n"), HEARTBEAT_MS);
    // pi が終わったら、bridge_exit を流し終えてから接続を閉じる
    const onExit = () => setTimeout(() => res.end(), 100);
    s.once("exit", onExit);
    const stop = () => {
      clearInterval(beat);
      s.off("event", onEvent);
      s.off("exit", onExit);
      s.lastActivity = Date.now();
    };
    req.on("close", stop);
  }

  /**
   * prompt を送る。拡張コマンド（/memory review など）は、pi がコマンドの処理を終えてから response を返す
   * （確認ダイアログの応答待ちのあいだは返らない）。そのため "/" で始まる発言は短く待つだけにし、
   * 返らなければ「実行中」として先に受理を返す。結果はイベント（notify など）で届く。
   */
  async function sendPrompt(s: PiSession, cmd: Record<string, unknown>): Promise<unknown> {
    if (!String(cmd.message).trim().startsWith("/")) return s.command(cmd);
    const sent = s.command(cmd, COMMAND_PROMPT_TIMEOUT_MS);
    let settled = false;
    const early = sent.finally(() => (settled = true));
    const data = await Promise.race([early, new Promise((ok) => setTimeout(ok, COMMAND_PROMPT_WAIT_MS))]);
    if (settled) return data;
    sent.catch((e) => console.error(`[bridge] セッション ${s.id} のコマンドが失敗しました: ${(e as Error).message}`));
    return { disposition: "running" };
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://bridge.local");
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (!allowedPeer(req.socket.remoteAddress, req.socket.localAddress)) {
      throw new HttpError(403, "tailnet の外からは使えません");
    }
    if (method === "GET" && !path.startsWith("/api/") && path !== "/health") return serveStatic(res, path);
    if (!tokenMatches(config.token, req.headers.authorization)) throw new HttpError(401, "トークンが必要です");

    if (method === "GET" && path === "/health") {
      return json(res, 200, { ok: true, pi: version(), sessions: sessions.size, cwd: config.cwd });
    }
    if (path === "/api/models" && method === "GET") return json(res, 200, { models: await listModels() });
    if (path === "/api/sessions") {
      if (method === "GET") return json(res, 200, { sessions: [...sessions.values()].map(summary), max: config.maxSessions });
      if (method === "POST") return json(res, 201, await createSession(await readJson(req)));
    }
    if (path === "/api/review" && method === "GET") return json(res, 200, { proposals: listReview(config.memoryDir) });
    if (path === "/api/review/mark" && method === "POST") {
      try {
        const { rid, mark } = parseMarkRequest(await readJson(req));
        const item = markReview(config.memoryDir, rid, mark);
        console.error(`[bridge] REVIEW.md の r:${rid} に印を付けました（${mark}）`);
        return json(res, 200, { proposal: item });
      } catch (e) {
        if (e instanceof ReviewError) throw new HttpError(e.status, e.message);
        throw e;
      }
    }
    const m = /^\/api\/sessions\/([0-9a-f-]{36})(?:\/([a-z-]+))?$/.exec(path);
    if (!m) throw new HttpError(404, "見つかりません");
    const [, id, action] = m;

    if (!action && method === "DELETE") {
      const s = sessions.get(id);
      if (!s) throw new HttpError(404, `セッションがありません: ${id}`);
      await s.close();
      sessions.delete(id);
      console.error(`[bridge] セッション ${id} を終了しました`);
      return json(res, 200, { ok: true });
    }
    if (!action && method === "GET") {
      const s = getSession(id);
      return json(res, 200, { ...summary(s), state: await s.command({ type: "get_state" }) });
    }
    const s = getSession(id);
    if (action === "events" && method === "GET") {
      const q = url.searchParams.get("since") ?? req.headers["last-event-id"];
      const since = q !== undefined && q !== null && /^\d+$/.test(String(q)) ? Number(q) : undefined;
      return streamEvents(req, res, s, since);
    }
    if (method !== "POST") throw new HttpError(405, "このメソッドは使えません");
    const body = await readJson(req);
    switch (action) {
      case "prompt": {
        const message = typeof body.message === "string" ? body.message : "";
        if (!message.trim()) throw new HttpError(400, "message が必要です");
        const mode = body.mode === "steer" || body.mode === "followUp" ? body.mode : undefined;
        // 実行中に送られた発言は、指定が無ければ実行が終わってから渡す（follow-up）
        const behavior = mode ?? (s.streaming ? "followUp" : undefined);
        const data = await sendPrompt(s, { type: "prompt", message, ...(behavior ? { streamingBehavior: behavior } : {}) });
        // 名前が無ければ、最初の発言（コマンド以外）から付ける
        if (!s.name && !message.trim().startsWith("/")) {
          await setName(s, autoName(message)).catch((e) => console.error(`[bridge] 名前を付けられませんでした: ${(e as Error).message}`));
        }
        return json(res, 202, { accepted: true, ...(data as object) });
      }
      case "abort":
        await s.command({ type: "abort" }, 120_000);
        return json(res, 200, { ok: true });
      case "model":
        return json(res, 200, { model: await setModel(s, body.model ?? body) });
      case "ui-response":
        try {
          s.respondToDialog(body as { id: string });
        } catch (e) {
          throw new HttpError(409, (e as Error).message);
        }
        return json(res, 200, { ok: true });
      case "name":
        await setName(s, cleanName(body.name));
        return json(res, 200, { name: s.name });
      case "state":
        return json(res, 200, { state: await s.command({ type: "get_state" }), stats: await s.command({ type: "get_session_stats" }) });
      default:
        throw new HttpError(404, "見つかりません");
    }
  }

  function serveStatic(res: ServerResponse, path: string): void {
    const rel = path === "/" ? "index.html" : decodeURIComponent(path).replace(/^\/+/, "");
    const abs = normalize(join(config.webDir, rel));
    if (!abs.startsWith(config.webDir + sep) || !existsSync(abs) || !statSync(abs).isFile()) {
      throw new HttpError(404, "見つかりません");
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      "Content-Type": CONTENT_TYPES[extname(abs)] ?? "application/octet-stream",
      "Cache-Control": "no-cache",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'",
    });
    res.end(readFileSync(abs));
  }

  const server = createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(`[bridge] ${req.method} ${req.url}: ${(e as Error).stack}`);
      if (res.headersSent) {
        res.end();
        return;
      }
      json(res, status, { error: (e as Error).message });
    });
  });

  // アイドルの終了：実行中でなく、SSE の接続も無く、最後の動きから idleMs 経ったセッションを止める
  const reaper = setInterval(() => {
    for (const [id, s] of sessions) {
      if (s.status === "exited") {
        sessions.delete(id);
        continue;
      }
      if (!s.streaming && s.listenerCount("event") === 0 && Date.now() - s.lastActivity > config.idleMs) {
        console.error(`[bridge] セッション ${id} をアイドルのため終了します`);
        sessions.delete(id);
        s.close().catch((e) => console.error(`[bridge] 終了に失敗しました: ${(e as Error).message}`));
      }
    }
  }, Math.min(60_000, Math.max(1_000, config.idleMs / 4)));
  reaper.unref();

  return {
    server,
    sessions,
    listen: () =>
      new Promise((ok, ng) => {
        server.once("error", ng);
        server.listen(config.port, config.host, () => ok((server.address() as { port: number }).port));
      }),
    async close() {
      clearInterval(reaper);
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
      await Promise.all([...sessions.values()].map((s) => s.close(3_000)));
      sessions.clear();
    },
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "本文が大きすぎます");
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, "本文は JSON オブジェクトにしてください");
  }
}

/** 直接起動されたとき（systemd から）。 */
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = configFromEnv();
    const bridge = createBridge(config);
    const port = await bridge.listen();
    console.error(`[bridge] ${config.host}:${port} で待ち受けています（作業フォルダ ${config.cwd}、ストア ${config.memoryDir}）`);
    const shutdown = async () => {
      console.error("[bridge] 終了します");
      await bridge.close();
      process.exit(0);
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  } catch (e) {
    console.error(`[bridge] 起動できませんでした: ${(e as Error).message}`);
    process.exit(1);
  }
}
