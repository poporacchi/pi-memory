// Pi ブリッジのフロントエンド（ビルド不要の単一ページ）。
// - API は共有トークン（Authorization: Bearer）で呼ぶ。トークンは初回に入力し、この端末の localStorage に保存する
// - イベントは SSE を fetch で読む（EventSource はヘッダーを付けられないため）。切れたら since つきで再接続する
// - 本文はすべて textContent で入れる（HTML として解釈しない）
"use strict";

const TOKEN_KEY = "piBridgeToken";
const SESSION_KEY = "piBridgeSession";
const $ = (id) => document.getElementById(id);

const st = {
  token: load(TOKEN_KEY),
  sessionId: load(SESSION_KEY),
  lastSeq: undefined, // 受け取った最後の seq（再接続で since に使う）
  streaming: false,
  stream: undefined, // 実行中の SSE の AbortController
  retry: 0,
  current: undefined, // 組み立て中のアシスタント発言 { el, blocks: Map }
  skipping: false, // スナップショットで描画済みのメッセージのイベントを読み飛ばしている
  rendered: new Set(), // 描画済みメッセージ（role:timestamp）
  tools: new Map(), // toolCallId → details 要素
  statuses: new Map(), // 拡張の setStatus
  dialogId: undefined,
  sessions: [], // ブリッジのセッション一覧（定期的に取り直す）
  maxSessions: 3,
};
const POLL_MS = 4000;

function load(k) { try { return localStorage.getItem(k) || undefined; } catch { return undefined; } }
function save(k, v) { try { v === undefined ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* 保存できない環境では毎回入力 */ } }

// ---------- API ----------
class ApiError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${st.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { logout("トークンが違います"); throw new ApiError(401, "トークンが違います"); }
  if (!res.ok) throw new ApiError(res.status, data.error || `HTTP ${res.status}`);
  return data;
}

// ---------- 画面 ----------
function showLogin(message) {
  $("app").hidden = true;
  $("login").hidden = false;
  $("login-error").hidden = !message;
  $("login-error").textContent = message || "";
  $("token").focus();
}

function logout(message) {
  stopStream();
  st.token = undefined;
  save(TOKEN_KEY, undefined);
  showLogin(message);
}

function toast(message, kind = "info", ms = 5000) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  $("toasts").append(el);
  setTimeout(() => el.remove(), ms);
}

function setConn(state) {
  const el = $("conn");
  el.className = `dot ${state}`;
  el.title = { on: "接続中", wait: "再接続中", off: "未接続" }[state] || "";
}

function setStatus(text) {
  const parts = [text, ...st.statuses.values()].filter(Boolean);
  $("status").hidden = parts.length === 0;
  $("status").textContent = parts.join(" ／ ");
}
let baseStatus = "";
function status(text) { baseStatus = text; setStatus(baseStatus); }

function setStreaming(on) {
  st.streaming = on;
  updateSend();
  if (!on) {
    st.current?.el.classList.remove("streaming");
  }
}

function updateSend() {
  const btn = $("send");
  const hasText = $("input").value.trim() !== "";
  const stop = st.streaming && !hasText;
  btn.classList.toggle("stop", stop);
  btn.textContent = stop ? "停止" : "送信";
  btn.setAttribute("aria-label", stop ? "実行を停止" : st.streaming ? "実行後に送る" : "送信");
  btn.disabled = !st.sessionId;
}

const chat = () => $("chat");
const nearBottom = () => chat().scrollHeight - chat().scrollTop - chat().clientHeight < 120;
function scrollDown(force) { if (force || nearBottom()) chat().scrollTop = chat().scrollHeight; }

function clearChat() {
  chat().querySelectorAll(".msg").forEach((n) => n.remove());
  st.rendered.clear();
  st.tools.clear();
  st.current = undefined;
  $("empty").hidden = !!st.sessionId;
}

function addEl(cls, text) {
  const el = document.createElement("div");
  el.className = `msg ${cls}`;
  if (text !== undefined) el.textContent = text;
  chat().append(el);
  $("empty").hidden = true;
  return el;
}

/** 本文を描く：``` で囲まれた部分だけ等幅の枠にし、他はそのまま（HTML は解釈しない）。 */
function fillText(el, text) {
  el.replaceChildren();
  const parts = String(text).split(/```[^\n]*\n?/);
  parts.forEach((p, i) => {
    if (!p) return;
    const node = document.createElement(i % 2 ? "pre" : "span");
    node.textContent = i % 2 ? p.replace(/\n$/, "") : p;
    el.append(node);
  });
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c.type === "text" ? c.text : c.type === "image" ? "［画像］" : "")).join("");
}

function details(cls, summary, body, open = false) {
  const d = document.createElement("details");
  d.className = cls;
  d.open = open;
  const s = document.createElement("summary");
  s.textContent = summary;
  const b = document.createElement("div");
  b.className = "body";
  b.textContent = body || "";
  d.append(s, b);
  return d;
}

function brief(args) {
  if (!args || typeof args !== "object") return "";
  const v = args.command ?? args.query ?? args.path ?? args.op ?? Object.values(args)[0];
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  return s.length > 60 ? `${s.slice(0, 60)}…` : s;
}

/** ツール呼び出しの折りたたみ要素（toolCallId ごとに1つ。結果は後から同じ要素へ入れる）。 */
function toolEl(id, name, args, parent) {
  let d = st.tools.get(id);
  if (!d) {
    d = details("tool", `🔧 ${name}${args ? `  ${brief(args)}` : ""}`, args ? JSON.stringify(args, null, 2) : "");
    (parent || addEl("assistant")).append(d);
    st.tools.set(id, d);
  }
  return d;
}

function setToolResult(id, name, result, isError, running) {
  const d = st.tools.get(id) || toolEl(id, name, undefined);
  d.classList.toggle("running", !!running);
  d.classList.toggle("failed", !!isError);
  const body = d.querySelector(".body");
  const args = body.dataset.args ?? body.textContent;
  body.dataset.args = args;
  const out = contentText(result?.content ?? result);
  body.textContent = `${args}${args ? "\n\n── 結果 ──\n" : ""}${out}`;
}

// ---------- メッセージの描画 ----------
const keyOf = (m) => `${m.role}:${m.timestamp}`;

function renderMessage(m) {
  if (st.rendered.has(keyOf(m))) return;
  st.rendered.add(keyOf(m));
  switch (m.role) {
    case "user":
      addEl("user", contentText(m.content));
      break;
    case "assistant": {
      const el = addEl("assistant");
      renderAssistantContent(el, m);
      break;
    }
    case "toolResult":
      setToolResult(m.toolCallId, m.toolName, m, m.isError, false);
      break;
    case "custom":
      if (m.display !== false) addEl("note", contentText(m.content));
      break;
    case "compactionSummary":
      addEl("note", "（ここまでの会話は要約されました）");
      break;
    case "bashExecution":
      addEl("assistant").append(details("tool", `$ ${m.command}`, m.output));
      break;
    default:
      break; // 知らない役割は表示しない
  }
}

function renderAssistantContent(el, m) {
  el.replaceChildren();
  for (const c of m.content || []) {
    if (c.type === "text") {
      const t = document.createElement("div");
      t.className = "text";
      fillText(t, c.text);
      el.append(t);
    } else if (c.type === "thinking" && c.thinking) {
      el.append(details("thinking", "考えたこと", c.thinking));
    } else if (c.type === "toolCall") {
      const old = st.tools.get(c.id);
      if (old) el.append(old);
      else toolEl(c.id, c.name, c.arguments, el);
    }
  }
  if (m.stopReason === "error" || m.errorMessage) {
    const e = document.createElement("div");
    e.className = "error";
    e.textContent = `エラー: ${m.errorMessage || "応答に失敗しました"}`;
    el.append(e);
  } else if (m.stopReason === "aborted") {
    const e = document.createElement("div");
    e.className = "muted";
    e.textContent = "（停止しました）";
    el.append(e);
  }
}

/** 組み立て中のアシスタント発言の、contentIndex ごとの要素。 */
function block(index, kind) {
  const cur = st.current;
  let b = cur.blocks.get(index);
  if (!b) {
    if (kind === "thinking") {
      b = details("thinking", "考えています…", "");
      b.dataset.kind = "thinking";
    } else {
      b = document.createElement("div");
      b.className = "text";
      b.dataset.kind = "text";
      b.dataset.raw = "";
    }
    cur.el.append(b);
    cur.blocks.set(index, b);
  }
  return b;
}

function onAssistantUpdate(ev) {
  if (!st.current) return;
  const k = ev.type;
  if (k === "text_delta") {
    const b = block(ev.contentIndex, "text");
    b.dataset.raw += ev.delta;
    fillText(b, b.dataset.raw);
  } else if (k === "text_end") {
    const b = block(ev.contentIndex, "text");
    b.dataset.raw = ev.content;
    fillText(b, ev.content);
  } else if (k === "thinking_delta") {
    const b = block(ev.contentIndex, "thinking");
    b.querySelector(".body").textContent += ev.delta;
  } else if (k === "thinking_end") {
    const b = block(ev.contentIndex, "thinking");
    b.querySelector("summary").textContent = "考えたこと";
    b.querySelector(".body").textContent = ev.content;
  } else if (k === "toolcall_start") {
    st.current.blocks.set(ev.contentIndex, toolEl(ev.id, ev.toolName, undefined, st.current.el));
  } else if (k === "toolcall_end") {
    const c = ev.toolCall;
    const d = toolEl(c.id, c.name, c.arguments, st.current.el);
    d.querySelector("summary").textContent = `🔧 ${c.name}  ${brief(c.arguments)}`;
    const body = d.querySelector(".body");
    body.dataset.args = JSON.stringify(c.arguments, null, 2);
    body.textContent = body.dataset.args;
  }
  scrollDown();
}

// ---------- イベント ----------
function onSnapshot(s) {
  clearChat();
  for (const m of s.messages || []) renderMessage(m);
  st.lastSeq = s.seq;
  setStreaming(!!s.streaming);
  setModelLabel(s.state?.model);
  setSessionName(s.state?.sessionName);
  for (const d of s.dialogs || []) openDialog(d);
  if (!s.dialogs?.some((d) => d.id === st.dialogId)) closeDialog();
  status(s.streaming ? "実行中…" : "");
  scrollDown(true);
}

function onEvent(e) {
  switch (e.type) {
    case "agent_start":
      setStreaming(true);
      status("実行中…");
      break;
    case "agent_settled":
      setStreaming(false);
      status(e.aborted ? "停止しました" : "");
      if (e.aborted) setTimeout(() => baseStatus === "停止しました" && status(""), 3000);
      break;
    case "message_start": {
      const m = e.message;
      st.skipping = st.rendered.has(keyOf(m));
      if (st.skipping) break;
      if (m.role === "assistant") {
        st.rendered.add(keyOf(m));
        st.current = { el: addEl("assistant streaming"), blocks: new Map() };
      }
      break;
    }
    case "message_update":
      if (!st.skipping) onAssistantUpdate(e.assistantMessageEvent);
      break;
    case "message_end": {
      const m = e.message;
      if (st.skipping) { st.skipping = false; break; }
      if (m.role === "assistant" && st.current) {
        renderAssistantContent(st.current.el, m);
        st.current.el.classList.remove("streaming");
        st.current = undefined;
      } else {
        renderMessage(m);
      }
      scrollDown();
      break;
    }
    case "tool_execution_start":
      toolEl(e.toolCallId, e.toolName, e.args).classList.add("running");
      break;
    case "tool_execution_update":
      setToolResult(e.toolCallId, e.toolName, e.partialResult, false, true);
      break;
    case "tool_execution_end":
      setToolResult(e.toolCallId, e.toolName, e.result, e.isError, false);
      break;
    case "queue_update": {
      const n = (e.steering?.length || 0) + (e.followUp?.length || 0);
      status(n ? `実行後に送る発言 ${n}件` : st.streaming ? "実行中…" : "");
      break;
    }
    case "compaction_start":
      status(`会話を要約しています（${{ manual: "手動", threshold: "上限に近づいたため", overflow: "上限を超えたため" }[e.reason] || e.reason}）…`);
      break;
    case "compaction_end":
      status(e.result ? "要約しました" : e.aborted ? "要約を中止しました" : `要約に失敗しました: ${e.errorMessage || ""}`);
      if (e.result) addEl("note", "（ここまでの会話は要約されました）");
      break;
    case "auto_retry_start":
      status(`再試行 ${e.attempt}/${e.maxAttempts}（${e.errorMessage || ""}）`);
      break;
    case "auto_retry_end":
      status(e.success ? "実行中…" : `再試行に失敗しました: ${e.finalError || ""}`);
      break;
    case "extension_ui_request":
      onUiRequest(e);
      break;
    case "bridge_dialog_closed":
      if (st.dialogId === e.id) closeDialog();
      break;
    case "bridge_dialog_unsupported": {
      // input・editor はスマホでは扱わない（ブリッジが取り消しを返し済み）
      const what = e.title ? `「${e.title}」の入力` : "この入力";
      addEl("note", `${what}はこの画面では扱えません。端末の Pi で操作してください。`);
      toast(`${what}はこの画面では扱えません。端末の Pi で操作してください`, "warning", 8000);
      break;
    }
    case "session_info_changed":
      setSessionName(e.name);
      refreshSessions();
      break;
    case "extension_error":
      toast(`拡張のエラー: ${e.error}`, "error", 8000);
      break;
    case "bridge_exit":
      setStreaming(false);
      addEl("note error", `セッションの pi が終了しました（${e.code ?? e.signal}）。メニューから新しいセッションを始めてください。`);
      forgetSession();
      break;
    default:
      break;
  }
}

function onUiRequest(e) {
  switch (e.method) {
    case "select": case "confirm":
      openDialog(e);
      break;
    case "notify":
      toast(e.message, e.notifyType || "info", e.notifyType === "error" ? 10000 : 6000);
      break;
    case "setStatus":
      if (e.statusText) st.statuses.set(e.statusKey, e.statusText); else st.statuses.delete(e.statusKey);
      setStatus(baseStatus);
      break;
    case "setWidget": {
      const id = `w-${e.widgetKey}`;
      let el = document.getElementById(id);
      if (!e.widgetLines) { el?.remove(); break; }
      if (!el) { el = document.createElement("pre"); el.id = id; $("widgets").append(el); }
      el.textContent = e.widgetLines.join("\n");
      break;
    }
    case "setTitle":
      document.title = e.title || "Pi";
      break;
    case "set_editor_text":
      $("input").value = e.text || "";
      autosize();
      break;
    default:
      addEl("note", `未対応のイベント: ${e.method}（端末の Pi で操作してください）`);
  }
}

// ---------- 拡張のダイアログ ----------
function openDialog(req) {
  const dlg = $("ask");
  st.dialogId = req.id;
  $("ask-title").textContent = req.title || "確認";
  $("ask-message").textContent = req.message || "";
  const body = $("ask-body");
  const actions = $("ask-actions");
  body.replaceChildren();
  actions.replaceChildren();
  const button = (label, cls, fn) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    if (cls) b.className = cls;
    b.onclick = fn;
    return b;
  };
  const cancel = button("キャンセル", "", () => answer({ cancelled: true }));
  if (req.method === "confirm" && isReviewConfirm(req)) {
    // 記憶の反映：端末と同じ一覧（タイトルと本文）を省略せずに見せ、2択で答える
    actions.append(button("やめる", "", () => answer({ confirmed: false })), button("反映する", "primary", () => answer({ confirmed: true })));
  } else if (req.method === "confirm") {
    actions.append(button("いいえ", "", () => answer({ confirmed: false })), button("はい", "primary", () => answer({ confirmed: true })));
  } else if (req.method === "select") {
    for (const o of req.options || []) body.append(button(o, "", () => answer({ value: o })));
    actions.append(cancel);
  }
  if (!dlg.open) dlg.showModal();
}

/** /memory review の確認ダイアログか（拡張 src/extension.ts の runReview が出すタイトル）。 */
function isReviewConfirm(req) {
  return typeof req.title === "string" && req.title.startsWith("pi-memory review:");
}

function closeDialog() {
  st.dialogId = undefined;
  if ($("ask").open) $("ask").close();
}

async function answer(resp) {
  const id = st.dialogId;
  closeDialog();
  if (!id) return;
  try {
    await api("POST", `/api/sessions/${st.sessionId}/ui-response`, { id, ...resp });
  } catch (e) {
    toast(`応答できませんでした: ${e.message}`, "error");
  }
}

// ---------- SSE ----------
function stopStream() {
  st.stream?.abort();
  st.stream = undefined;
}

async function connect() {
  stopStream();
  if (!st.sessionId || !st.token) return;
  const ctl = new AbortController();
  st.stream = ctl;
  const sid = st.sessionId;
  setConn("wait");
  try {
    const q = st.lastSeq !== undefined ? `?since=${st.lastSeq}` : "";
    const res = await fetch(`/api/sessions/${sid}/events${q}`, { headers: { Authorization: `Bearer ${st.token}` }, signal: ctl.signal });
    if (res.status === 401) return logout("トークンが違います");
    if (res.status === 404 || res.status === 410) {
      forgetSession();
      addEl("note", "セッションは終了しています。新しいセッションを始めてください。");
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    setConn("on");
    st.retry = 0;
    await readSse(res.body, ctl.signal);
    if (!ctl.signal.aborted) throw new Error("接続が切れました");
  } catch (e) {
    if (ctl.signal.aborted || st.stream !== ctl) return;
    setConn("wait");
    const delay = Math.min(10_000, 1000 * 2 ** st.retry++);
    setTimeout(() => st.stream === ctl && connect(), delay);
  }
}

async function readSse(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (!signal.aborted) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += decoder.decode(value, { stream: true });
    let at;
    while ((at = buf.indexOf("\n\n")) >= 0) {
      const raw = buf.slice(0, at);
      buf = buf.slice(at + 2);
      let name = "message", id, data = "";
      for (const line of raw.split("\n")) {
        if (line.startsWith("event: ")) name = line.slice(7);
        else if (line.startsWith("id: ")) id = Number(line.slice(4));
        else if (line.startsWith("data: ")) data += line.slice(6);
      }
      if (!data) continue;
      const payload = JSON.parse(data);
      if (name === "snapshot") onSnapshot(payload);
      else {
        if (id !== undefined) st.lastSeq = Math.max(st.lastSeq ?? 0, id);
        onEvent(payload);
      }
    }
  }
}

// ---------- セッションとモデル ----------
/** 上部バーに今のモデル名を出す（モデルはブリッジの設定 PI_BRIDGE_MODEL で固定。画面からは切り替えない）。 */
function setModelLabel(model) {
  if (!model) return;
  const n = String(model.name || model.id);
  $("model").textContent = /flash/i.test(n) ? "Flash-Next" : n;
  $("model").title = `${model.provider}/${model.id}`;
}

/** 開いているセッションの表示名（名前が無ければ、まだ発言していない新しいセッション）。 */
function displayName(s) {
  return s?.name || "新しいセッション（未発言）";
}

function setSessionName(name) {
  const cur = st.sessions.find((s) => s.id === st.sessionId);
  if (cur && name !== undefined) cur.name = name || null;
  $("session-name").textContent = st.sessionId ? displayName(cur ?? { name }) : "セッションなし";
}

/** 開いているセッションから離れる（ブリッジ側のセッションは閉じない）。 */
function forgetSession() {
  stopStream();
  st.sessionId = undefined;
  st.lastSeq = undefined;
  save(SESSION_KEY, undefined);
  setConn("off");
  setStreaming(false);
  setSessionName();
  $("empty").hidden = false;
}

/** 別のセッションへ切り替える（会話はスナップショットから描き直す）。 */
function openSession(id) {
  if (id === st.sessionId) return;
  forgetSession();
  clearChat();
  closeDialog();
  st.sessionId = id;
  save(SESSION_KEY, id);
  setSessionName();
  updateSend();
  connect();
}

async function newSession() {
  const btn = $("start-btn");
  btn.disabled = true;
  status("セッションを起動しています…");
  try {
    const s = await api("POST", "/api/sessions", {});
    setModelLabel(s.state?.model);
    await refreshSessions();
    openSession(s.id);
    status("");
    $("input").focus();
  } catch (e) {
    status("");
    if (e.status === 429) {
      toast(`${e.message}`, "warning", 8000);
      showSessions();
    } else {
      toast(`セッションを始められませんでした: ${e.message}`, "error", 10000);
    }
  } finally {
    btn.disabled = false;
  }
}

/** セッションを閉じる（子プロセスを止める。記憶と pi のセッションファイルは残る）。 */
async function closeSession(id = st.sessionId) {
  if (!id) return;
  const s = st.sessions.find((x) => x.id === id);
  const warn = s?.streaming ? "\n応答を生成中です。閉じると中断されます。" : "";
  if (!confirm(`「${displayName(s)}」を閉じますか？（記憶は消えません）${warn}`)) return;
  try {
    await api("DELETE", `/api/sessions/${id}`);
  } catch (e) {
    toast(e.message, "warning");
  }
  if (id === st.sessionId) {
    forgetSession();
    clearChat();
  }
  await refreshSessions();
  if ($("sessions").open) renderSessions();
}

async function renameSession(id = st.sessionId) {
  if (!id) return;
  const s = st.sessions.find((x) => x.id === id);
  const name = prompt("セッションの名前", s?.name || "");
  if (name === null || !name.trim()) return;
  try {
    await api("POST", `/api/sessions/${id}/name`, { name });
    await refreshSessions();
    if ($("sessions").open) renderSessions();
  } catch (e) {
    toast(`名前を変えられませんでした: ${e.message}`, "error");
  }
}

/** ブリッジのセッション一覧を取り直し、上部バーの「他が応答中」の印を更新する。 */
async function refreshSessions() {
  try {
    const r = await api("GET", "/api/sessions");
    st.sessions = r.sessions.filter((s) => s.status !== "exited").sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    st.maxSessions = r.max;
  } catch {
    return; // 一時的に取れなくても表示はそのまま
  }
  const others = st.sessions.filter((s) => s.id !== st.sessionId && s.streaming).length;
  $("busy").hidden = others === 0;
  $("busy").textContent = `他 ${others}件 応答中`;
  setSessionName();
  if ($("sessions").open) renderSessions();
}

function relTime(iso) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  return min < 1 ? "たった今" : min < 60 ? `${min}分前` : `${Math.round(min / 60)}時間前`;
}

function renderSessions() {
  const list = $("session-list");
  list.replaceChildren();
  if (st.sessions.length === 0) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "セッションはありません";
    list.append(li);
  }
  for (const s of st.sessions) {
    const li = document.createElement("li");
    if (s.id === st.sessionId) li.className = "current";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "open";
    const title = document.createElement("span");
    title.className = "title";
    title.textContent = displayName(s);
    const meta = document.createElement("span");
    meta.className = `meta${s.streaming ? " running" : ""}`;
    meta.textContent = [s.streaming ? "応答を生成中" : "待機中", s.id === st.sessionId ? "表示中" : "", `最終 ${relTime(s.lastActivity)}`]
      .filter(Boolean)
      .join("・");
    open.append(title, meta);
    open.onclick = () => {
      $("sessions").close();
      openSession(s.id);
    };
    const rename = document.createElement("button");
    rename.type = "button";
    rename.textContent = "名前";
    rename.onclick = () => renameSession(s.id);
    const close = document.createElement("button");
    close.type = "button";
    close.className = "close";
    close.textContent = "閉じる";
    close.onclick = () => closeSession(s.id);
    li.append(open, rename, close);
    list.append(li);
  }
  $("session-max").textContent = `同時に開けるのは ${st.maxSessions} つまで（${st.sessions.length} / ${st.maxSessions}）`;
  $("sessions-new").disabled = st.sessions.length >= st.maxSessions;
}

async function showSessions() {
  await refreshSessions();
  renderSessions();
  if (!$("sessions").open) $("sessions").showModal();
}

async function send() {
  const input = $("input");
  const message = input.value.trim();
  if (!message) {
    if (st.streaming) return abort();
    return;
  }
  if (!st.sessionId) await newSession();
  if (!st.sessionId) return;
  input.value = "";
  autosize();
  updateSend();
  if (!(await sendPrompt(message))) {
    input.value = message;
    autosize();
    updateSend();
  }
}

/** 今のセッションへ発言（またはコマンド）を送る。送れたら true。 */
async function sendPrompt(message) {
  try {
    const r = await api("POST", `/api/sessions/${st.sessionId}/prompt`, { message });
    if (r.disposition === "queued") toast("実行が終わったら送ります", "info", 3000);
    refreshSessions();
    return true;
  } catch (e) {
    toast(`送れませんでした: ${e.message}`, "error");
    if (e.status === 404 || e.status === 410) forgetSession();
    return false;
  }
}

// ---------- 記憶の承認（REVIEW.md の印付け） ----------
const KIND_LABEL = { add: "追加", replace: "置換", delete: "削除" };
const MARKS = [
  { mark: "approved", label: "承認", cls: "approve" },
  { mark: "rejected", label: "却下", cls: "reject" },
  { mark: "pending", label: "未定", cls: "pending" },
];
st.review = [];

async function showReview() {
  try {
    st.review = (await api("GET", "/api/review")).proposals;
  } catch (e) {
    toast(`承認の案を読めませんでした: ${e.message}`, "error");
    return;
  }
  renderReview();
  if (!$("review").open) $("review").showModal();
}

function renderReview() {
  const list = $("review-list");
  list.replaceChildren();
  $("review-empty").hidden = st.review.length > 0;
  for (const p of st.review) list.append(reviewItem(p));
  const n = (m) => st.review.filter((p) => p.mark === m).length;
  $("review-count").textContent = st.review.length ? `承認 ${n("approved")}・却下 ${n("rejected")}・未定 ${n("pending")}` : "";
  $("review-apply").disabled = n("approved") + n("rejected") === 0;
}

function reviewItem(p) {
  const li = document.createElement("li");
  li.className = p.mark;
  const meta = document.createElement("div");
  meta.className = "meta";
  const kind = document.createElement("span");
  kind.className = "kind";
  kind.textContent = KIND_LABEL[p.kind] || p.kind;
  meta.append(kind, [`r:${p.rid}`, p.target ? `対象 c:${p.target}` : "", p.date, p.category || ""].filter(Boolean).join(" ・ "));
  li.append(meta);
  if (p.target) {
    const cur = document.createElement("div");
    cur.className = "current";
    cur.textContent = p.targetBody !== undefined ? `現在：${p.targetBody}` : "現在：（MEMORY.md に見つかりません）";
    li.append(cur);
  }
  const body = document.createElement("div");
  body.className = "body";
  body.textContent = p.kind === "delete" ? `理由：${p.body}` : p.body;
  li.append(body);
  const src = document.createElement("div");
  src.className = "sources";
  src.textContent = p.sources.length
    ? `根拠：${p.sources.map((s) => `c:${s.id}（${s.sourceType || "種別不明"}）`).join(" ")}`
    : "根拠：なし";
  li.append(src);
  const marks = document.createElement("div");
  marks.className = "marks";
  for (const m of MARKS) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = m.cls;
    b.textContent = m.label;
    b.setAttribute("aria-pressed", String(p.mark === m.mark));
    b.onclick = () => setReviewMark(p.rid, m.mark);
    marks.append(b);
  }
  li.append(marks);
  return li;
}

async function setReviewMark(rid, mark) {
  try {
    const { proposal } = await api("POST", "/api/review/mark", { rid, mark });
    st.review = st.review.map((p) => (p.rid === rid ? proposal : p));
    renderReview();
  } catch (e) {
    toast(`印を付けられませんでした: ${e.message}`, "error");
    if (e.status === 404) showReview(); // 端末側で処理されたなどで変わっていれば読み直す
  }
}

/** 反映へ進む：今のセッションへ /memory review を送る。確認ダイアログ（反映する／やめる）が返ってくる。 */
async function startReviewApply() {
  $("review").close();
  if (!st.sessionId) await newSession();
  if (!st.sessionId) return;
  await sendPrompt("/memory review");
}

async function abort() {
  $("send").disabled = true;
  status("停止しています…");
  try {
    await api("POST", `/api/sessions/${st.sessionId}/abort`);
  } catch (e) {
    toast(`停止できませんでした: ${e.message}`, "error");
  } finally {
    updateSend();
  }
}

async function showStats() {
  try {
    const { state, stats } = await api("POST", `/api/sessions/${st.sessionId}/state`, {});
    const ctx = stats.contextUsage;
    toast(
      [
        `モデル: ${state.model?.id ?? "—"}`,
        `メッセージ: ${state.messageCount}件`,
        ctx ? `文脈: ${ctx.percent ?? "—"}%（${ctx.tokens ?? "—"} / ${ctx.contextWindow}）` : "",
        state.sessionFile ? `記録: ${state.sessionFile.split("/").pop()}` : "",
      ].filter(Boolean).join("\n"),
      "info",
      10000,
    );
  } catch (e) {
    toast(e.message, "warning");
  }
}

function autosize() {
  const t = $("input");
  t.style.height = "auto";
  t.style.height = `${Math.min(t.scrollHeight, window.innerHeight * 0.4)}px`;
}

// ---------- 起動 ----------
async function start() {
  if (!st.token) return showLogin();
  $("login").hidden = true;
  $("app").hidden = false;
  try {
    await api("GET", "/health");
  } catch (e) {
    if (e.status !== 401) toast(`ブリッジにつながりません: ${e.message}`, "error", 10000);
    if (e.status === 401) return;
  }
  await refreshSessions();
  if (st.sessionId && !st.sessions.some((s) => s.id === st.sessionId && s.status === "ready")) forgetSession();
  if (!st.sessionId && st.sessions.length) {
    const recent = [...st.sessions].sort((a, b) => b.lastActivity.localeCompare(a.lastActivity))[0];
    st.sessionId = recent.id;
    save(SESSION_KEY, recent.id);
  }
  clearChat();
  setSessionName();
  updateSend();
  if (st.sessionId) connect(); else setConn("off");
  setInterval(() => document.visibilityState === "visible" && st.token && refreshSessions(), POLL_MS);
}

$("login-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  st.token = $("token").value.trim();
  save(TOKEN_KEY, st.token);
  $("token").value = "";
  start();
});
$("composer").addEventListener("submit", (ev) => { ev.preventDefault(); send(); });
$("input").addEventListener("input", () => { autosize(); updateSend(); });
$("input").addEventListener("keydown", (ev) => {
  // 物理キーボードでは Ctrl/⌘+Enter で送信（スマホの改行キーは改行のまま）
  if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); send(); }
});
$("start-btn").addEventListener("click", newSession);
$("list-btn").addEventListener("click", showSessions);
$("session-btn").addEventListener("click", showSessions);
$("sessions-close").addEventListener("click", () => $("sessions").close());
$("sessions-new").addEventListener("click", () => {
  $("sessions").close();
  newSession();
});
$("help-btn").addEventListener("click", () => $("help").showModal());
$("review-btn").addEventListener("click", showReview);
$("review-close").addEventListener("click", () => $("review").close());
$("review-apply").addEventListener("click", startReviewApply);
$("help-close").addEventListener("click", () => $("help").close());
$("menu-btn").addEventListener("click", () => {
  $("menu").returnValue = ""; // Esc で閉じたときに前回の選択を繰り返さない
  $("menu").showModal();
});
$("menu").addEventListener("close", () => {
  const v = $("menu").returnValue;
  if (v === "new") newSession();
  else if (v === "list") showSessions();
  else if (v === "review") showReview();
  else if (v === "rename") renameSession();
  else if (v === "end") closeSession();
  else if (v === "help") $("help").showModal();
  else if (v === "stats" && st.sessionId) showStats();
  else if (v === "logout" && confirm("この端末に保存したトークンを消しますか？")) logout();
});
$("ask").addEventListener("cancel", (ev) => { ev.preventDefault(); answer({ cancelled: true }); });
// 画面に戻ってきたら SSE をつなぎ直す（スマホはバックグラウンドで接続が黙って止まることがあるため。since で続きから）
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && st.sessionId && st.token) connect();
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => undefined);

start();
