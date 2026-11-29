/**
 * pi --mode rpc の子プロセス1つ（＝ブリッジの1セッション）を管理する。
 *
 * - stdin へコマンドを JSONL で書き、stdout の JSONL を読む（jsonl.ts。LF でだけ区切る）。
 * - id 付きの response は、送ったコマンドの Promise に返す。prompt の response は「受理」であって完了ではない。
 * - それ以外（セッションイベント、拡張 UI の要求）は通し番号（seq）を付けて保持し、購読者へ流す。
 *   SSE の再接続で取りこぼしを埋められるよう、直近の一定数を持っておく。
 * - stdout はプロトコル専用。pi の stderr は診断ログとして、ブリッジの stderr（journal）へそのまま流す。
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { JsonlSplitter } from "./jsonl.ts";

/** 保持するイベントの上限（超えたら古い方から捨てる。再接続はスナップショットで補う）。 */
export const EVENT_BUFFER_LIMIT = 5000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
/** 応答を待つ拡張 UI のメソッドのうち、フロントで扱うもの（notify などは通知だけで応答不要）。 */
const DIALOG_METHODS = new Set(["select", "confirm"]);
/** 応答を待つが、スマホでは扱わないメソッド。ブリッジがすぐ取り消し（cancelled）を返し、端末での操作を案内する。 */
const UNSUPPORTED_DIALOG_METHODS = new Set(["input", "editor"]);

export interface PiSessionOptions {
  id: string;
  /** 起動するコマンドと引数（例：["pi", "--mode", "rpc", ...]） */
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** 起動確認（get_state）の待ち時間 */
  startTimeoutMs?: number;
}

export interface BufferedEvent {
  seq: number;
  data: Record<string, unknown>;
}

export type SessionStatus = "starting" | "ready" | "exited";

interface Pending {
  resolve: (data: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class PiSession extends EventEmitter {
  readonly id: string;
  readonly createdAt = new Date();
  lastActivity = Date.now();
  status: SessionStatus = "starting";
  /** 実行中か（agent_start から agent_settled まで） */
  streaming = false;
  /** 実行中の run の最初のイベントの seq（再接続時に、その run の途中経過を流し直すため） */
  runStartSeq: number | undefined;
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  /** セッションの名前（指定、または最初の発言から自動で付ける） */
  name: string | undefined;
  /** 応答待ちの拡張 UI（ダイアログ）。再接続したクライアントにも出し直す */
  readonly pendingDialogs = new Map<string, Record<string, unknown>>();

  private readonly opts: PiSessionOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private readonly pending = new Map<string, Pending>();
  private readonly events: BufferedEvent[] = [];
  private nextSeq = 1;
  private nextCommandId = 1;

  constructor(opts: PiSessionOptions) {
    super();
    this.id = opts.id;
    this.opts = opts;
  }

  /** 最後に付けた seq（イベントがまだ無ければ 0）。 */
  get seq(): number {
    return this.nextSeq - 1;
  }

  /** 子プロセスを起動し、get_state が返るまで待つ。 */
  async start(): Promise<Record<string, unknown>> {
    const [cmd, ...args] = this.opts.argv;
    const child = spawn(cmd, args, { cwd: this.opts.cwd, env: this.opts.env, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    const splitter = new JsonlSplitter();
    child.stdout.on("data", (chunk: Buffer) => {
      for (const line of splitter.push(chunk)) this.handleLine(line);
    });
    child.stdout.on("end", () => {
      for (const line of splitter.end()) this.handleLine(line);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(prefixLines(`[pi ${this.id.slice(0, 8)}] `, chunk.toString("utf8")));
    });
    child.stdin.on("error", (e) => console.error(`[bridge] セッション ${this.id} の stdin に書けません: ${e.message}`));
    const exited = new Promise<never>((_, reject) => {
      child.on("error", (e) => reject(new Error(`pi を起動できませんでした: ${e.message}`)));
      child.on("exit", (code, signal) => reject(new Error(`pi が起動直後に終了しました（${code ?? signal}）`)));
    });
    child.on("exit", (code, signal) => this.handleExit(code, signal));
    exited.catch(() => undefined); // 起動後の終了は handleExit で扱う
    const state = (await Promise.race([
      this.command({ type: "get_state" }, this.opts.startTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS),
      exited,
    ])) as Record<string, unknown>;
    this.status = "ready";
    return state;
  }

  /**
   * コマンドを送り、対応する response の data を返す（success: false なら例外）。
   */
  command(cmd: Record<string, unknown>, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<unknown> {
    if (!this.child || this.status === "exited") return Promise.reject(new Error("セッションは終了しています"));
    const id = `bridge-${this.nextCommandId++}`;
    this.lastActivity = Date.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${String(cmd.type)} の応答がありません（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ ...cmd, id });
    });
  }

  /** 拡張 UI のダイアログへ応答する（応答待ちでない id なら例外）。 */
  respondToDialog(response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }): void {
    if (!this.pendingDialogs.has(response.id)) throw new Error(`応答待ちのダイアログではありません: ${response.id}`);
    const out: Record<string, unknown> = { type: "extension_ui_response", id: response.id };
    if (response.cancelled) out.cancelled = true;
    else if (typeof response.confirmed === "boolean") out.confirmed = response.confirmed;
    else if (typeof response.value === "string") out.value = response.value;
    else throw new Error("value・confirmed・cancelled のいずれかが必要です");
    this.write(out);
    this.lastActivity = Date.now();
    this.resolveDialog(response.id);
  }

  /** seq より後のイベント。保持範囲から外れていれば undefined（取りこぼしあり）。 */
  eventsSince(seq: number): BufferedEvent[] | undefined {
    if (seq >= this.seq) return [];
    const oldest = this.events[0]?.seq ?? this.nextSeq;
    if (seq + 1 < oldest) return undefined;
    return this.events.filter((e) => e.seq > seq);
  }

  /** 実行中の run のイベント（実行中でなければ空）。保持範囲から外れた分は含まれない。 */
  currentRunEvents(): BufferedEvent[] {
    if (!this.streaming || this.runStartSeq === undefined) return [];
    return this.events.filter((e) => e.seq >= this.runStartSeq!);
  }

  /**
   * 終了させる。stdin を閉じて順序立てた終了を求め、graceMs 待っても終わらなければ SIGTERM、さらに待って SIGKILL。
   */
  async close(graceMs = 10_000): Promise<void> {
    const child = this.child;
    if (!child || this.status === "exited") return;
    const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.stdin.end();
    const term = setTimeout(() => child.kill("SIGTERM"), graceMs);
    const kill = setTimeout(() => child.kill("SIGKILL"), graceMs * 2);
    await done;
    clearTimeout(term);
    clearTimeout(kill);
  }

  private write(record: Record<string, unknown>): void {
    // JSON.stringify は U+2028・U+2029 をそのまま出すが、pi 側も LF でしか区切らないので問題ない
    this.child!.stdin.write(`${JSON.stringify(record)}\n`);
  }

  private handleLine(line: string): void {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line);
    } catch {
      console.error(`[bridge] セッション ${this.id}: JSON として読めない行を読み飛ばしました（${line.length}文字）`);
      return;
    }
    if (record.type === "response") {
      const p = typeof record.id === "string" ? this.pending.get(record.id) : undefined;
      if (!p) {
        console.error(`[bridge] セッション ${this.id}: 対応するコマンドのない response: ${String(record.error ?? record.command)}`);
        return;
      }
      this.pending.delete(record.id as string);
      clearTimeout(p.timer);
      if (record.success === false) p.reject(new Error(String(record.error ?? "失敗しました")));
      else p.resolve(record.data);
      return;
    }
    this.lastActivity = Date.now();
    if (record.type === "agent_start" && !this.streaming) {
      this.streaming = true;
      this.runStartSeq = this.nextSeq;
    }
    if (record.type === "extension_ui_request" && UNSUPPORTED_DIALOG_METHODS.has(String(record.method))) {
      // pi 側を待たせたままにしないよう、表示より先に取り消しを返す
      this.write({ type: "extension_ui_response", id: record.id, cancelled: true });
      this.push({ type: "bridge_dialog_unsupported", id: record.id, method: record.method, title: record.title ?? "" });
      return;
    }
    if (record.type === "extension_ui_request" && DIALOG_METHODS.has(String(record.method))) {
      const id = String(record.id);
      this.pendingDialogs.set(id, record);
      // pi 側は timeout が来たら既定値で自動的に閉じるので、こちらも同じ時刻に応答待ちから外す
      if (typeof record.timeout === "number") setTimeout(() => this.resolveDialog(id), record.timeout).unref();
    }
    this.push(record);
    if (record.type === "agent_settled") {
      this.streaming = false;
      this.runStartSeq = undefined;
    }
  }

  /** ダイアログを応答待ちから外し、他のクライアントにも閉じたことを知らせる。 */
  private resolveDialog(id: string): void {
    if (this.pendingDialogs.delete(id)) this.push({ type: "bridge_dialog_closed", id });
  }

  private push(data: Record<string, unknown>): void {
    const e = { seq: this.nextSeq++, data };
    this.events.push(e);
    if (this.events.length > EVENT_BUFFER_LIMIT) this.events.splice(0, this.events.length - EVENT_BUFFER_LIMIT);
    this.emit("event", e);
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.status = "exited";
    this.streaming = false;
    this.exitInfo = { code, signal };
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`pi が終了しました（${code ?? signal}）`));
      this.pending.delete(id);
    }
    this.pendingDialogs.clear();
    this.push({ type: "bridge_exit", code, signal });
    this.emit("exit", code, signal);
  }
}

function prefixLines(prefix: string, text: string): string {
  return text.replace(/^(?=.)/gm, prefix);
}
