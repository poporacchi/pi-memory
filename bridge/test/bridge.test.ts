/**
 * ブリッジの受け入れ条件（模擬 pi を使う。実物の pi との疎通は README の手順で別に確かめる）：
 * - JSONL は LF でだけ区切る（U+2028・U+2029 で切らない）
 * - トークンなし・誤ったトークンのリクエストは拒否する（静的ファイルだけは返す）
 * - セッション作成 → 発言 → SSE でテキストの断片と agent_settled を受け取る
 * - SSE の切断と再接続：since で続きだけ、取りこぼしや初回はスナップショットで作り直す
 * - abort、モデル切り替え、拡張 UI のダイアログの中継、同時セッションの上限、終了
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { JsonlSplitter } from "../jsonl.ts";
import { allowedPeer, autoName, type Bridge, createBridge, tokenMatches } from "../server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = "t".repeat(32);
let bridge: Bridge;
let base: string;

before(async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-bridge-"));
  bridge = createBridge({
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    cwd: join(tmp, "work"),
    memoryDir: join(tmp, "store"),
    piCommand: [process.execPath, "--no-warnings", join(HERE, "mock-pi.ts")],
    extension: "/dev/null",
    maxSessions: 2,
    idleMs: 60 * 60_000,
    webDir: join(HERE, "..", "web"),
  });
  base = `http://127.0.0.1:${await bridge.listen()}`;
});
after(() => bridge.close());

const auth = { Authorization: `Bearer ${TOKEN}` };

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = auth) {
  const res = await fetch(base + path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface SseEvent {
  event: string;
  id?: number;
  data: any;
}

/** SSE を読み、条件を満たすイベントが来るまで集める（fetch で読むのでヘッダー認証が使える）。 */
async function sse(path: string, until: (e: SseEvent, all: SseEvent[]) => boolean, timeoutMs = 5_000): Promise<SseEvent[]> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const res = await fetch(base + path, { headers: auth, signal: ctl.signal });
  assert.equal(res.status, 200);
  const all: SseEvent[] = [];
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const e: SseEvent = { event: "message", data: undefined };
        for (const line of block.split("\n")) {
          if (line.startsWith("event: ")) e.event = line.slice(7);
          else if (line.startsWith("id: ")) e.id = Number(line.slice(4));
          else if (line.startsWith("data: ")) e.data = JSON.parse(line.slice(6));
        }
        if (e.data === undefined) continue;
        all.push(e);
        if (until(e, all)) return all;
      }
    }
  } catch (e) {
    if ((e as Error).name !== "AbortError") throw e;
    throw new Error(`SSE が条件を満たさないまま終わりました: ${JSON.stringify(all.map((x) => x.data?.type ?? x.event))}`);
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
  return all;
}

const settled = (e: SseEvent) => e.data?.type === "agent_settled";
const text = (events: SseEvent[]) =>
  events
    .filter((e) => e.data?.type === "message_update")
    .map((e) => e.data.assistantMessageEvent.delta)
    .join("");

test("JSONL：LF でだけ区切り、U+2028・U+2029 と分割された UTF-8 を壊さない。CRLF も受け付ける", () => {
  const sp = new JsonlSplitter();
  const line = JSON.stringify({ t: "a b c" });
  const bytes = Buffer.from(`${line}\r\n{"x":"日本`, "utf8");
  const cut = bytes.length - 2; // 「本」の途中で切る
  assert.deepEqual(sp.push(bytes.subarray(0, cut)), [line]);
  assert.deepEqual(sp.push(Buffer.concat([bytes.subarray(cut), Buffer.from('"}\n')])), ['{"x":"日本"}']);
  assert.deepEqual(sp.end(), []);
});

test("トークンなし・誤ったトークンは 401。静的ファイル（アプリの外枠）はトークンなしで返す", async () => {
  assert.equal(tokenMatches(TOKEN, `Bearer ${TOKEN}`), true);
  assert.equal(tokenMatches(TOKEN, `Bearer ${TOKEN}x`), false);
  assert.equal((await api("GET", "/health", undefined, {})).status, 401);
  assert.equal((await api("GET", "/api/sessions", undefined, { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await api("POST", "/api/sessions", {}, {})).status, 401);
  const res = await fetch(`${base}/api/sessions/00000000-0000-0000-0000-000000000000/events`);
  assert.equal(res.status, 401);
  await res.body?.cancel();
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>/);
  assert.equal((await fetch(`${base}/../server.ts`)).status, 404, "web/ の外は返さない");
  const h = await api("GET", "/health");
  assert.deepEqual([h.status, h.body.pi], [200, "mock-pi 0.0.0"]);
});

test("セッション作成（モデル指定）→ 発言 → SSE で断片と agent_settled を受け取る → 終了", async () => {
  const c = await api("POST", "/api/sessions", { model: "local-flash/flash" });
  assert.equal(c.status, 201);
  assert.equal(c.body.state.model.id, "flash");
  const id = c.body.id;
  const stream = sse(`/api/sessions/${id}/events`, settled);
  await new Promise((r) => setTimeout(r, 100)); // 購読してから送る
  const p = await api("POST", `/api/sessions/${id}/prompt`, { message: "やあ" });
  assert.deepEqual([p.status, p.body.disposition], [202, "started"]);
  const events = await stream;
  assert.equal(events[0].event, "snapshot", "最初はスナップショット");
  assert.equal(text(events), "こんにちは 改行区切り です", "U+2028・U+2029 で切れていない");
  assert.ok(events.filter((e) => e.id !== undefined).every((e, i, a) => i === 0 || e.id! > a[i - 1].id!), "seq は増えていく");
  const list = await api("GET", "/api/sessions");
  assert.deepEqual(list.body.sessions.map((s: { id: string }) => s.id), [id]);
  assert.equal((await api("DELETE", `/api/sessions/${id}`)).status, 200);
  assert.equal((await api("POST", `/api/sessions/${id}/prompt`, { message: "x" })).status, 404);
});

test("SSE の再接続：since が保持範囲内なら続きだけ、無ければスナップショット（完了済みのメッセージ入り）", async () => {
  const { body } = await api("POST", "/api/sessions", {});
  const id = body.id;
  const first = sse(`/api/sessions/${id}/events`, settled);
  await new Promise((r) => setTimeout(r, 100));
  await api("POST", `/api/sessions/${id}/prompt`, { message: "一回目" });
  const ev1 = await first;
  const lastSeq = ev1.at(-1)!.id!;

  // 切断中に2回目が進む
  await api("POST", `/api/sessions/${id}/prompt`, { message: "二回目" });
  await new Promise((r) => setTimeout(r, 300));
  const resumed = await sse(`/api/sessions/${id}/events?since=${lastSeq}`, settled);
  assert.notEqual(resumed[0].event, "snapshot", "取りこぼしが無ければスナップショットは出さない");
  assert.equal(resumed[0].id, lastSeq + 1, "続きから");
  assert.equal(text(resumed), "こんにちは 改行区切り です");

  // 初回接続（since なし）はスナップショットで、完了済みの会話が入る
  const fresh = await sse(`/api/sessions/${id}/events`, (e) => e.event === "snapshot");
  assert.equal(fresh[0].data.messages.length, 4);
  assert.equal(fresh[0].data.streaming, false);
  await api("DELETE", `/api/sessions/${id}`);
});

test("実行中に再接続すると、スナップショットのあと実行中の run を最初から流し直す", async () => {
  const { body } = await api("POST", "/api/sessions", {});
  const id = body.id;
  await api("POST", `/api/sessions/${id}/prompt`, { message: "slow 長い返答" });
  await new Promise((r) => setTimeout(r, 300));
  const events = await sse(`/api/sessions/${id}/events`, (_, all) => all.filter((e) => e.data?.type === "message_update").length >= 20);
  assert.equal(events[0].event, "snapshot");
  assert.equal(events[0].data.streaming, true);
  assert.equal(events[1].data.type, "agent_start", "run の最初から");
  assert.match(text(events), /^0 1 2 3 /);

  // 実行中の発言は follow-up として受理される。abort で止まり、aborted つきで settled になる
  const q = await api("POST", `/api/sessions/${id}/prompt`, { message: "あとでこれも" });
  assert.equal(q.body.disposition, "queued");
  const stream = sse(`/api/sessions/${id}/events?since=${events.at(-1)!.id}`, settled);
  assert.equal((await api("POST", `/api/sessions/${id}/abort`)).status, 200);
  const rest = await stream;
  assert.equal(rest.at(-1)!.data.aborted, true);
  await api("DELETE", `/api/sessions/${id}`);
});

test("モデルの切り替え。存在しないモデルはエラーを返す", async () => {
  const { body } = await api("POST", "/api/sessions", {});
  const ok = await api("POST", `/api/sessions/${body.id}/model`, { model: "local-flash/flash" });
  assert.deepEqual([ok.status, ok.body.model.id], [200, "flash"]);
  const ng = await api("POST", `/api/sessions/${body.id}/model`, { model: "nowhere/x" });
  assert.equal(ng.status, 500);
  assert.match(ng.body.error, /Model not found/);
  assert.equal((await api("POST", `/api/sessions/${body.id}/model`, { model: "bad" })).status, 400);
  const models = await api("GET", "/api/models");
  assert.deepEqual(models.body.models.map((m: { id: string }) => m.id), ["qwen3.8-pi", "flash"]);
  await api("DELETE", `/api/sessions/${body.id}`);
});

test("拡張 UI：confirm をフロントへ中継し、応答を pi へ返す。再接続しても応答待ちのダイアログが見える", async () => {
  const { body } = await api("POST", "/api/sessions", {});
  const id = body.id;
  const ask = sse(`/api/sessions/${id}/events`, (e) => e.data?.method === "confirm");
  await new Promise((r) => setTimeout(r, 100));
  const t0 = Date.now();
  const accepted = await api("POST", `/api/sessions/${id}/prompt`, { message: "/confirm" });
  assert.deepEqual([accepted.status, accepted.body.disposition], [202, "running"], "ダイアログ待ちのコマンドは「実行中」として先に受理を返す");
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal((await api("POST", `/api/sessions/${id}/prompt`, { message: "/quick" })).body.disposition, "handled", "すぐ終わるコマンドは pi の response をそのまま返す");
  const req = (await ask).at(-1)!.data;
  assert.equal(req.title, "消しますか？");
  const again = await sse(`/api/sessions/${id}/events`, (e) => e.event === "snapshot");
  assert.deepEqual(again[0].data.dialogs.map((d: { id: string }) => d.id), [req.id]);

  const answer = sse(`/api/sessions/${id}/events?since=${(await ask).at(-1)!.id}`, (e) => e.data?.method === "notify");
  assert.equal((await api("POST", `/api/sessions/${id}/ui-response`, { id: req.id, confirmed: true })).status, 200);
  const got = await answer;
  assert.ok(got.some((e) => e.data?.type === "bridge_dialog_closed" && e.data.id === req.id));
  assert.match(got.at(-1)!.data.message, /"confirmed":true/);
  assert.equal((await api("POST", `/api/sessions/${id}/ui-response`, { id: req.id, confirmed: true })).status, 409, "二重の応答は拒否");
  await api("DELETE", `/api/sessions/${id}`);
});

test("同時セッションの上限、pi の異常終了は bridge_exit として知らせ、以後は 410", async () => {
  const a = await api("POST", "/api/sessions", {});
  const b = await api("POST", "/api/sessions", {});
  const c = await api("POST", "/api/sessions", {});
  assert.equal(c.status, 429);
  const exit = sse(`/api/sessions/${a.body.id}/events`, (e) => e.data?.type === "bridge_exit");
  await new Promise((r) => setTimeout(r, 100));
  await api("POST", `/api/sessions/${a.body.id}/prompt`, { message: "/crash" }).catch(() => undefined);
  const ev = await exit;
  assert.equal(ev.at(-1)!.data.code, 3);
  assert.equal((await api("POST", `/api/sessions/${a.body.id}/prompt`, { message: "x" })).status, 410);
  const d = await api("POST", "/api/sessions", {});
  assert.equal(d.status, 201, "終了したセッションは数に入らない");
  await api("DELETE", `/api/sessions/${b.body.id}`);
  await api("DELETE", `/api/sessions/${d.body.id}`);
});

test("モデルは設定（defaultModel）で固定できる：指定なしのセッション作成でもそのモデルになる", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "pi-bridge-"));
  const fixed = createBridge({
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    cwd: join(tmp, "work"),
    memoryDir: join(tmp, "store"),
    piCommand: [process.execPath, "--no-warnings", join(HERE, "mock-pi.ts")],
    extension: "/dev/null",
    maxSessions: 1,
    idleMs: 60 * 60_000,
    webDir: join(HERE, "..", "web"),
    defaultModel: "local-flash/flash",
  });
  const url = `http://127.0.0.1:${await fixed.listen()}`;
  try {
    const res = await fetch(`${url}/api/sessions`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{}" });
    const body = (await res.json()) as { state: { model: { id: string } } };
    assert.deepEqual([res.status, body.state.model.id], [201, "flash"]);
  } finally {
    await fixed.close();
  }
});

test("接続元の制限：localhost どうしと、tailnet から tailscale の IP 宛てだけを通す", () => {
  assert.equal(allowedPeer("127.0.0.1", "127.0.0.1"), true, "tailscale serve 経由");
  assert.equal(allowedPeer("::ffff:127.0.0.1", "::ffff:127.0.0.1"), true);
  assert.equal(allowedPeer("::ffff:100.100.10.1", "::ffff:100.100.10.2"), true, "tailnet の IP で直接");
  assert.equal(allowedPeer("fd7a:115c:a1e0::1", "fd7a:115c:a1e0::2"), true);
  assert.equal(allowedPeer("::ffff:192.168.1.20", "::ffff:192.168.1.132"), false, "LAN からは断る");
  assert.equal(allowedPeer("::ffff:100.100.10.1", "::ffff:192.168.1.132"), false, "LAN の口に来た偽の tailnet アドレス");
  assert.equal(allowedPeer("::ffff:172.17.0.2", "::ffff:172.17.0.1"), false, "docker");
  assert.equal(allowedPeer("::ffff:100.200.0.1", "::ffff:100.100.10.2"), false, "100.64.0.0/10 の外");
});

test("セッションの名前：指定・最初の発言からの自動命名（コマンドでは付けない）・変更", async () => {
  assert.equal(autoName("  来週の旅行の計画を立てたい。候補は京都と金沢\n二行目", new Date(2026, 10, 29)), "11/29 来週の旅行の計画を立てたい。候補は京都と…");
  const named = await api("POST", "/api/sessions", { name: "買い物メモ" });
  assert.equal(named.body.name, "買い物メモ");
  assert.equal(named.body.state.sessionName, "買い物メモ", "pi のセッションにも名前を付ける");
  const plain = await api("POST", "/api/sessions", {});
  assert.equal(plain.body.name, null);
  await api("POST", `/api/sessions/${plain.body.id}/prompt`, { message: "/confirm" });
  assert.equal((await api("GET", `/api/sessions/${plain.body.id}`)).body.name, null, "コマンドでは付けない");
  await api("POST", `/api/sessions/${plain.body.id}/ui-response`, { id: (await waitDialog(plain.body.id)).id, cancelled: true });
  await api("POST", `/api/sessions/${plain.body.id}/prompt`, { message: "旅行の相談" });
  const now = new Date();
  assert.equal((await api("GET", `/api/sessions/${plain.body.id}`)).body.name, `${now.getMonth() + 1}/${now.getDate()} 旅行の相談`);
  await api("POST", `/api/sessions/${plain.body.id}/prompt`, { message: "別の発言" }).catch(() => undefined);
  assert.match((await api("GET", `/api/sessions/${plain.body.id}`)).body.name, /旅行の相談$/, "2回目以降は変えない");
  const r = await api("POST", `/api/sessions/${plain.body.id}/name`, { name: "  京都 旅行  " });
  assert.deepEqual([r.status, r.body.name], [200, "京都 旅行"]);
  assert.equal((await api("POST", `/api/sessions/${plain.body.id}/name`, { name: " " })).status, 400);
  await api("DELETE", `/api/sessions/${named.body.id}`);
  await api("DELETE", `/api/sessions/${plain.body.id}`);
});

test("2つのセッションを行き来しても会話は混ざらない。一覧で実行中のセッションが分かる", async () => {
  const a = (await api("POST", "/api/sessions", { name: "A" })).body.id;
  const b = (await api("POST", "/api/sessions", { name: "B" })).body.id;
  const doneA = sse(`/api/sessions/${a}/events`, settled);
  await new Promise((r) => setTimeout(r, 100));
  await api("POST", `/api/sessions/${a}/prompt`, { message: "A の話題" });
  await doneA;
  await api("POST", `/api/sessions/${b}/prompt`, { message: "slow B の話題" });
  await new Promise((r) => setTimeout(r, 200));
  const list = (await api("GET", "/api/sessions")).body.sessions as Array<{ id: string; streaming: boolean; name: string }>;
  assert.deepEqual(list.map((s) => [s.name, s.streaming]), [["A", false], ["B", true]]);
  const snapA = await sse(`/api/sessions/${a}/events`, (e) => e.event === "snapshot");
  assert.deepEqual(snapA[0].data.messages.filter((m: { role: string }) => m.role === "user").map((m: { content: string }) => m.content), ["A の話題"]);
  const snapB = await sse(`/api/sessions/${b}/events`, (e) => e.event === "snapshot");
  assert.deepEqual(snapB[0].data.messages.filter((m: { role: string }) => m.role === "user").map((m: { content: string }) => m.content), ["slow B の話題"]);
  await api("POST", `/api/sessions/${b}/abort`);
  await api("DELETE", `/api/sessions/${a}`);
  await api("DELETE", `/api/sessions/${b}`);
});

/** 応答待ちのダイアログが出るまで待つ。 */
async function waitDialog(id: string): Promise<{ id: string }> {
  for (let i = 0; i < 50; i++) {
    const snap = await sse(`/api/sessions/${id}/events`, (e) => e.event === "snapshot");
    if (snap[0].data.dialogs.length) return snap[0].data.dialogs[0];
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("ダイアログが出ませんでした");
}

test("拡張 UI：input・editor はスマホで扱わず、ブリッジがすぐ取り消しを返して端末での操作を案内する", async () => {
  const { body } = await api("POST", "/api/sessions", {});
  const id = body.id;
  const got = sse(`/api/sessions/${id}/events`, (e) => e.data?.method === "notify");
  await new Promise((r) => setTimeout(r, 100));
  await api("POST", `/api/sessions/${id}/prompt`, { message: "/input" });
  const events = await got;
  const notice = events.find((e) => e.data?.type === "bridge_dialog_unsupported");
  assert.equal(notice?.data.method, "input");
  assert.equal(notice?.data.title, "名前は？");
  assert.ok(!events.some((e) => e.data?.type === "extension_ui_request" && e.data.method === "input"), "ダイアログとしては流さない");
  assert.match(events.at(-1)!.data.message, /"cancelled":true/, "pi へは取り消しが返っている");
  const snap = await sse(`/api/sessions/${id}/events`, (e) => e.event === "snapshot");
  assert.deepEqual(snap[0].data.dialogs, [], "応答待ちとして残らない");
  await api("DELETE", `/api/sessions/${id}`);
});
