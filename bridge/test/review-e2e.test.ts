/**
 * 実物の pi を使った、記憶の承認と purge の通し確認（テスト用の一時ストアを使い、本番の記憶には触れない）。
 * pi の起動に数秒かかるので、既定では飛ばす。実行するには：
 *   PI_BRIDGE_E2E=1 node --test --no-warnings bridge/test/review-e2e.test.ts
 *
 * 確かめること：
 * - フロントと同じ API で、印付け（承認1・却下1・未定1）→ /memory review → confirm の中継 → 反映。
 *   MEMORY.md には承認分だけが入る
 * - confirm で「やめる」（confirmed: false）なら何も反映されない
 * - confirm に答えないまま画面を閉じても（SSE の切断）何も反映されず、セッションを閉じれば pi の待ちも解消する
 * - /memory purge の select と confirm がブリッジ経由で動く
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { note } from "../../src/ops.ts";
import { appendProposals, parseReview } from "../../src/review.ts";
import { withLock } from "../../src/store.ts";
import { makeStore, NOW, openIndex, readStoreFile, writeStoreFile } from "../../test/helpers.ts";
import { type Bridge, createBridge } from "../server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = "e".repeat(32);
const SKIP = process.env.PI_BRIDGE_E2E !== "1" ? "PI_BRIDGE_E2E=1 のときだけ実物の pi で動かす" : false;
const MEMORY = "# 長期記憶\n\n- 駐車場は第二駐車場 <!-- c:bbbbbbbb -->\n- 古い習慣 <!-- c:cccccccc -->\n";
let bridge: Bridge;
let base: string;
let store: string;

before(async () => {
  if (SKIP) return;
  store = makeStore();
  const work = mkdtempSync(join(tmpdir(), "pi-e2e-work-"));
  mkdirSync(work, { recursive: true });
  bridge = createBridge({
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    cwd: work,
    memoryDir: store,
    piCommand: (process.env.PI_BRIDGE_PI_COMMAND ?? "pi").split(/\s+/),
    extension: resolve(HERE, "..", "..", "src", "extension.ts"),
    maxSessions: 3,
    idleMs: 60 * 60_000,
    webDir: join(HERE, "..", "web"),
  });
  base = `http://127.0.0.1:${await bridge.listen()}`;
});
after(() => bridge?.close());

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

/** SSE を読み、条件を満たすイベントが来たら切断して返す（切断＝画面を閉じたのと同じ）。 */
async function waitEvent(id: string, since: number, pred: (d: any) => boolean, timeoutMs = 30_000): Promise<{ seq: number; data: any }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const res = await fetch(`${base}/api/sessions/${id}/events?since=${since}`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: ctl.signal });
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const seq = Number(/^id: (\d+)$/m.exec(block)?.[1] ?? since);
        const raw = /^data: (.*)$/m.exec(block)?.[1];
        if (!raw) continue;
        const data = JSON.parse(raw);
        if (pred(data)) return { seq, data };
      }
    }
  } finally {
    clearTimeout(timer);
    ctl.abort();
  }
  throw new Error("イベントが来ないまま SSE が終わりました");
}

/** 案を3件（追加・置換・削除）用意し、フロントと同じ API で承認・却下・未定の印を付ける。 */
async function seedAndMark() {
  writeStoreFile(store, "MEMORY.md", MEMORY);
  writeStoreFile(store, "REVIEW.md", "");
  const idx = openIndex(store);
  idx.sync();
  const src = note(idx, "駐車場は地下駐車場に変わった", 5, NOW, undefined, "user_stated");
  const rids = withLock(store, () =>
    appendProposals(
      store,
      [
        { kind: "add", sources: [src.id], body: "通院は火曜日の午前" },
        { kind: "replace", target: "bbbbbbbb", sources: [src.id], body: "駐車場は地下駐車場" },
        { kind: "delete", target: "cccccccc", sources: [], body: "最近は当てはまらない" },
      ],
      "2026-11-28",
      (x) => idx.idInUse(x),
    ),
  );
  idx.close();
  assert.equal((await api("POST", "/api/review/mark", { rid: rids[0], mark: "approved" })).status, 200);
  assert.equal((await api("POST", "/api/review/mark", { rid: rids[1], mark: "rejected" })).status, 200);
  assert.equal((await api("POST", "/api/review/mark", { rid: rids[2], mark: "pending" })).status, 200);
  return rids;
}

async function openSession(): Promise<{ id: string; seq: number }> {
  const r = await api("POST", "/api/sessions", {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { id: r.body.id, seq: r.body.seq ?? 0 };
}

/** /memory review を送り、confirm が届くまで待つ。 */
async function startReview(id: string, since: number) {
  const ask = waitEvent(id, since, (d) => d.type === "extension_ui_request" && d.method === "confirm");
  const p = await api("POST", `/api/sessions/${id}/prompt`, { message: "/memory review" });
  assert.equal(p.status, 202, JSON.stringify(p.body));
  return ask;
}

test("印付け → /memory review → confirm（全文）→ 反映する：MEMORY.md には承認分だけが入る", { skip: SKIP, timeout: 90_000 }, async () => {
  const rids = await seedAndMark();
  const { id, seq } = await openSession();
  const ask = await startReview(id, seq);
  assert.match(ask.data.title, /^pi-memory review: 2件を処理します/);
  assert.match(ask.data.message, new RegExp(`承認 r:${rids[0]} 追加 通院は火曜日の午前`));
  assert.match(ask.data.message, new RegExp(`却下 r:${rids[1]} 置換 c:bbbbbbbb`));
  assert.doesNotMatch(ask.data.message, new RegExp(rids[2]), "未定の案は一覧に出ない");
  const done = waitEvent(id, ask.seq, (d) => d.method === "notify" && /反映/.test(d.message));
  assert.equal((await api("POST", `/api/sessions/${id}/ui-response`, { id: ask.data.id, confirmed: true })).status, 200);
  assert.match((await done).data.message, /反映 1件.*却下 1件/);
  const memory = readStoreFile(store, "MEMORY.md");
  assert.match(memory, /通院は火曜日の午前/);
  assert.match(memory, /駐車場は第二駐車場/);
  assert.match(memory, /古い習慣/);
  assert.deepEqual(parseReview(readStoreFile(store, "REVIEW.md")).map((p) => p.rid), [rids[2]]);
  await api("DELETE", `/api/sessions/${id}`);
});

test("confirm で「やめる」を選ぶと何も反映されない", { skip: SKIP, timeout: 90_000 }, async () => {
  await seedAndMark();
  const review = readStoreFile(store, "REVIEW.md");
  const { id, seq } = await openSession();
  const ask = await startReview(id, seq);
  const done = waitEvent(id, ask.seq, (d) => d.method === "notify" && /取りやめ/.test(d.message));
  await api("POST", `/api/sessions/${id}/ui-response`, { id: ask.data.id, confirmed: false });
  await done;
  assert.equal(readStoreFile(store, "MEMORY.md"), MEMORY);
  assert.equal(readStoreFile(store, "REVIEW.md"), review, "印も含めてそのまま");
  await api("DELETE", `/api/sessions/${id}`);
});

test("confirm に答えずに画面を閉じても反映されず、セッションを閉じれば pi の待ちも解消する", { skip: SKIP, timeout: 90_000 }, async () => {
  await seedAndMark();
  const review = readStoreFile(store, "REVIEW.md");
  const { id, seq } = await openSession();
  const ask = await startReview(id, seq); // 受け取った時点で SSE を切る（画面を閉じたのと同じ）
  await new Promise((r) => setTimeout(r, 2_000));
  assert.equal(readStoreFile(store, "MEMORY.md"), MEMORY, "未応答のあいだは反映されない");
  const list = await api("GET", "/api/sessions");
  assert.ok(list.body.sessions.some((s: { id: string }) => s.id === id), "セッションは残っている");
  const t0 = Date.now();
  assert.equal((await api("DELETE", `/api/sessions/${id}`)).status, 200);
  const took = Date.now() - t0;
  assert.ok(took < 25_000, `閉じるのに ${took}ms`);
  assert.equal(readStoreFile(store, "MEMORY.md"), MEMORY, "閉じても反映されない");
  assert.equal(readStoreFile(store, "REVIEW.md"), review);
  void ask;
  console.error(`# 未応答のまま閉じたときの終了まで: ${took}ms`);
});

test("/memory purge の select（文字列指定）と confirm（ID 指定）がブリッジ経由で動く", { skip: SKIP, timeout: 90_000 }, async () => {
  writeStoreFile(store, "MEMORY.md", MEMORY);
  const idx = openIndex(store);
  idx.sync();
  const a = note(idx, "合言葉はあおいそら", 3, NOW, undefined, "user_stated");
  const b = note(idx, "消してよいメモです", 3, NOW, undefined, "user_stated");
  const { id, seq } = await openSession();

  const sel = waitEvent(id, seq, (d) => d.type === "extension_ui_request" && d.method === "select");
  await api("POST", `/api/sessions/${id}/prompt`, { message: "/memory purge text あおいそら" });
  const s = await sel;
  assert.match(s.data.title, /purge: 1件/);
  const entry = s.data.options.find((o: string) => o.includes("エントリごと"));
  assert.ok(entry);
  const r1 = waitEvent(id, s.seq, (d) => d.method === "notify" && /purge/.test(d.message));
  await api("POST", `/api/sessions/${id}/ui-response`, { id: s.data.id, value: entry });
  await r1;
  const daily = () => readStoreFile(store, `memory/${NOW.getFullYear()}-${String(NOW.getMonth() + 1).padStart(2, "0")}-${String(NOW.getDate()).padStart(2, "0")}.md`);
  assert.doesNotMatch(daily(), /あおいそら/);
  assert.match(daily(), /消してよいメモです/);

  const conf = waitEvent(id, (await r1).seq, (d) => d.type === "extension_ui_request" && d.method === "confirm");
  await api("POST", `/api/sessions/${id}/prompt`, { message: `/memory purge c:${b.id}` });
  const c = await conf;
  assert.match(c.data.title, /エントリごと削除/);
  const r2 = waitEvent(id, c.seq, (d) => d.method === "notify" && /purge/.test(d.message));
  await api("POST", `/api/sessions/${id}/ui-response`, { id: c.data.id, confirmed: true });
  await r2;
  assert.doesNotMatch(daily(), /消してよいメモです/);
  void a;
  await api("DELETE", `/api/sessions/${id}`);
});
