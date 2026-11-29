/**
 * テスト用の模擬 pi（--mode rpc の振る舞いを最小限だけ真似る）。
 *
 * - get_state / get_messages / get_available_models / set_model / get_session_stats / abort / prompt に応答する
 * - prompt は「受理」を返してから、イベント（テキストの断片、agent_settled）を少しずつ流す。
 *   断片には U+2028 を含める（行境界として扱わないことの確認用）
 * - "slow" で始まる発言は abort されるまで断片を流し続ける
 * - "/confirm" は拡張 UI の confirm を、"/input" は input を出し、応答を通知で返す。
 *   prompt の response は実物と同じく、コマンドの処理が終わってから返す。"/quick" はすぐ返る拡張コマンド
 * - "/crash" はプロセスを異常終了させる
 */
import { JsonlSplitter } from "../jsonl.ts";

if (process.argv.includes("--version")) {
  console.log("mock-pi 0.0.0");
  process.exit(0);
}

const MODELS = [
  { provider: "local", id: "qwen3.8-pi", name: "qwen3.8-pi", contextWindow: 131072 },
  { provider: "local-flash", id: "flash", name: "Flash-Next", contextWindow: 131072 },
];
let model = MODELS[0];
let streaming = false;
let sessionName: string | undefined;
let aborted = false;
const messages: unknown[] = [];
const dialogs = new Map<string, (r: Record<string, unknown>) => void>();
let ts = 1_000;

const out = (r: unknown) => process.stdout.write(`${JSON.stringify(r)}\n`);
const ok = (id: unknown, command: string, data?: unknown) =>
  out({ id, type: "response", command, success: true, ...(data !== undefined ? { data } : {}) });
const fail = (id: unknown, command: string, error: string) => out({ id, type: "response", command, success: false, error });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run(text: string): Promise<void> {
  streaming = true;
  aborted = false;
  out({ type: "agent_start" });
  const user = { role: "user", content: text, timestamp: ts++ };
  out({ type: "message_start", message: user });
  out({ type: "message_end", message: user });
  messages.push(user);
  const assistantTs = ts++;
  out({ type: "message_start", message: { role: "assistant", content: [], timestamp: assistantTs } });
  const parts = text.startsWith("slow") ? Array.from({ length: 400 }, (_, i) => `${i} `) : ["こんにちは", " 改行区切り ", "です"];
  let full = "";
  for (const p of parts) {
    if (aborted) break;
    await sleep(text.startsWith("slow") ? 25 : 15);
    full += p;
    out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: p } });
  }
  const assistant = { role: "assistant", content: [{ type: "text", text: full }], timestamp: assistantTs, stopReason: aborted ? "aborted" : "stop" };
  out({ type: "message_end", message: assistant });
  messages.push(assistant);
  out({ type: "agent_end", messages: [user, assistant], willRetry: false });
  streaming = false;
  out({ type: "agent_settled", aborted });
}

async function handle(cmd: Record<string, unknown>): Promise<void> {
  const { id, type } = cmd;
  switch (type) {
    case "get_state":
      return ok(id, "get_state", { model, isStreaming: streaming, sessionId: "mock", messageCount: messages.length, ...(sessionName ? { sessionName } : {}) });
    case "get_messages":
      return ok(id, "get_messages", { messages });
    case "get_available_models":
      return ok(id, "get_available_models", { models: MODELS });
    case "set_session_name":
      sessionName = String(cmd.name);
      return ok(id, "set_session_name");
    case "get_session_stats":
      return ok(id, "get_session_stats", { totalMessages: messages.length });
    case "set_model": {
      const m = MODELS.find((x) => x.provider === cmd.provider && x.id === cmd.modelId);
      if (!m) return fail(id, "set_model", `Model not found: ${cmd.provider}/${cmd.modelId}`);
      model = m;
      return ok(id, "set_model", m);
    }
    case "abort":
      aborted = true;
      while (streaming) await sleep(5);
      return ok(id, "abort");
    case "prompt": {
      const text = String(cmd.message);
      if (text === "/crash") process.exit(3);
      // 実物の pi と同じく、拡張コマンドの response はコマンドの処理（ダイアログの応答待ちを含む）が終わってから返す
      if (text === "/confirm") {
        const rid = `ui-${ts++}`;
        out({ type: "extension_ui_request", id: rid, method: "confirm", title: "消しますか？", message: "元に戻せません" });
        const r = await new Promise<Record<string, unknown>>((res) => dialogs.set(rid, res));
        out({ type: "extension_ui_request", id: `ui-${ts++}`, method: "notify", message: `回答: ${JSON.stringify(r)}`, notifyType: "info" });
        ok(id, "prompt", { disposition: "handled" });
        return;
      }
      if (text === "/quick") return ok(id, "prompt", { disposition: "handled" });
      if (text === "/input") {
        const rid = `ui-${ts++}`;
        out({ type: "extension_ui_request", id: rid, method: "input", title: "名前は？" });
        const r = await new Promise<Record<string, unknown>>((res) => dialogs.set(rid, res));
        out({ type: "extension_ui_request", id: `ui-${ts++}`, method: "notify", message: `入力: ${JSON.stringify(r)}`, notifyType: "info" });
        ok(id, "prompt", { disposition: "handled" });
        return;
      }
      if (streaming && !cmd.streamingBehavior) return fail(id, "prompt", "Agent is already streaming");
      if (streaming) return ok(id, "prompt", { disposition: "queued" });
      ok(id, "prompt", { disposition: "started" });
      void run(text);
      return;
    }
    case "extension_ui_response": {
      const done = dialogs.get(String(id));
      dialogs.delete(String(id));
      done?.(cmd);
      return;
    }
    default:
      return fail(id, String(type), `Unknown command: ${String(type)}`);
  }
}

const splitter = new JsonlSplitter();
process.stdin.on("data", (chunk: Buffer) => {
  for (const line of splitter.push(chunk)) {
    try {
      void handle(JSON.parse(line));
    } catch {
      out({ type: "response", command: "parse", success: false, error: "Failed to parse command" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
