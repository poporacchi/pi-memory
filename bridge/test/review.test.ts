/**
 * 記憶の承認（REVIEW.md の印付け）の受け入れ条件：
 * - トークンなしでは /api/review にも /api/review/mark にも触れない
 * - 一覧は未処理の案（r:ID、種別、対象と現在の本文、本文、根拠と出典種別、現在の印）を返す
 * - 印付けは該当する見出し行の印1文字だけを変え、他の行は1バイトも変えない（parseReview で読める形のまま）
 * - 印付けだけでは MEMORY.md は変わらない。反映は /memory review（applyReview）を通したときだけで、承認分だけが入る
 * - 不正な指定・存在しない案・処理済みの案は拒否する
 */
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { note } from "../../src/ops.ts";
import { appendProposals, applyReview, parseReview } from "../../src/review.ts";
import { withLock } from "../../src/store.ts";
import { makeStore, NOW, openIndex, readStoreFile, writeStoreFile } from "../../test/helpers.ts";
import { setMarkInText } from "../review-api.ts";
import { type Bridge, createBridge } from "../server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = "r".repeat(32);
const MEMORY = "# 長期記憶\n\n- 駐車場は第二駐車場 <!-- c:bbbbbbbb -->\n- 古い習慣 <!-- c:cccccccc -->\n";
let bridge: Bridge;
let base: string;
let store: string;

before(async () => {
  store = makeStore();
  bridge = createBridge({
    token: TOKEN,
    host: "127.0.0.1",
    port: 0,
    cwd: join(store, "..", "work"),
    memoryDir: store,
    piCommand: [process.execPath, "--no-warnings", join(HERE, "mock-pi.ts")],
    extension: "/dev/null",
    maxSessions: 1,
    idleMs: 60 * 60_000,
    webDir: join(HERE, "..", "web"),
  });
  base = `http://127.0.0.1:${await bridge.listen()}`;
});
after(() => bridge.close());

/** テスト用ストアに案を3件（追加・置換・削除）用意する。 */
function seed() {
  writeStoreFile(store, "MEMORY.md", MEMORY);
  writeStoreFile(store, "REVIEW.md", "");
  const idx = openIndex(store);
  idx.sync();
  const src = note(idx, "駐車場は地下駐車場に変わった", 5, NOW, undefined, "user_stated");
  const rids = withLock(store, () =>
    appendProposals(
      store,
      [
        { kind: "add", sources: [src.id], body: "通院は火曜日の午前", category: "fact", sourceType: "user_stated" },
        { kind: "replace", target: "bbbbbbbb", sources: [src.id], body: "駐車場は地下駐車場" },
        { kind: "delete", target: "cccccccc", sources: [], body: "最近は当てはまらない" },
      ],
      "2026-11-28",
      (x) => idx.idInUse(x),
    ),
  );
  return { idx, src, rids };
}

async function api(method: string, path: string, body?: unknown, token: string | null = TOKEN) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

test("トークンなし・誤ったトークンでは一覧も印付けもできない", async () => {
  seed();
  const before = readStoreFile(store, "REVIEW.md");
  assert.equal((await api("GET", "/api/review", undefined, null)).status, 401);
  assert.equal((await api("GET", "/api/review", undefined, "x".repeat(32))).status, 401);
  const rid = parseReview(before)[0].rid;
  assert.equal((await api("POST", "/api/review/mark", { rid, mark: "approved" }, null)).status, 401);
  assert.equal(readStoreFile(store, "REVIEW.md"), before, "拒否したときは書き換えない");
});

test("一覧：未処理の案を、種別・対象の現在の本文・根拠の出典種別・現在の印つきで返す", async () => {
  const { src, rids } = seed();
  const { status, body } = await api("GET", "/api/review");
  assert.equal(status, 200);
  const [add, rep, del] = body.proposals;
  assert.deepEqual(body.proposals.map((p: { rid: string }) => p.rid), rids);
  assert.deepEqual(
    { kind: add.kind, mark: add.mark, body: add.body, date: add.date, category: add.category, sourceType: add.sourceType },
    { kind: "add", mark: "pending", body: "通院は火曜日の午前", date: "2026-11-28", category: "fact", sourceType: "user_stated" },
  );
  assert.deepEqual(add.sources, [{ id: src.id, sourceType: "user_stated" }]);
  assert.deepEqual([rep.kind, rep.target, rep.targetBody], ["replace", "bbbbbbbb", "駐車場は第二駐車場"]);
  assert.deepEqual([del.kind, del.target, del.targetBody, del.sources], ["delete", "cccccccc", "古い習慣", []]);
});

test("印付け：承認1・却下1・未定1。見出し行の印1文字だけが変わり、MEMORY.md は変わらない", async () => {
  const { rids } = seed();
  const before = readStoreFile(store, "REVIEW.md");
  const r1 = await api("POST", "/api/review/mark", { rid: rids[0], mark: "approved" });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.proposal.mark, "approved");
  assert.equal((await api("POST", "/api/review/mark", { rid: `r:${rids[1]}`, mark: "rejected" })).status, 200, "r: つきでも受け付ける");
  // 未定：一度承認してから戻す
  await api("POST", "/api/review/mark", { rid: rids[2], mark: "approved" });
  assert.equal((await api("POST", "/api/review/mark", { rid: rids[2], mark: "pending" })).body.proposal.mark, "pending");

  const after = readStoreFile(store, "REVIEW.md");
  const a = before.split("\n");
  const b = after.split("\n");
  assert.equal(a.length, b.length);
  const changed = a.flatMap((l, i) => (l === b[i] ? [] : [[l, b[i]]]));
  assert.deepEqual(
    changed.map(([x, y]) => [x.slice(0, 6), y.slice(0, 6), x.slice(6) === y.slice(6)]),
    [["- [ ] ", "- [x] ", true], ["- [ ] ", "- [-] ", true]],
    "変わったのは2行の印だけ",
  );
  assert.deepEqual(parseReview(after).map((p) => p.status), ["approved", "rejected", "pending"]);
  assert.equal(readStoreFile(store, "MEMORY.md"), MEMORY, "印付けでは MEMORY.md に触れない");
  assert.deepEqual(readdirSync(store).filter((f) => f.includes("pi-tmp") || f === ".lock"), [], "一時ファイルやロックを残さない");

  // 反映（/memory review の確認後に拡張が呼ぶもの）では承認分だけが入る
  const r = applyReview(openIndex(store), NOW);
  assert.deepEqual([r.applied.map((x) => x.rid), r.rejected], [[rids[0]], [rids[1]]]);
  const memory = readStoreFile(store, "MEMORY.md");
  assert.match(memory, /通院は火曜日の午前/);
  assert.match(memory, /駐車場は第二駐車場/, "却下した置換は入らない");
  assert.match(memory, /古い習慣/, "未定の削除は行わない");
  assert.deepEqual(parseReview(readStoreFile(store, "REVIEW.md")).map((p) => p.rid), [rids[2]], "未定だけが未処理に残る");
});

test("不正な指定・存在しない案・処理済みの案は拒否する", async () => {
  const { rids } = seed();
  await api("POST", "/api/review/mark", { rid: rids[0], mark: "approved" });
  applyReview(openIndex(store), NOW);
  const before = readStoreFile(store, "REVIEW.md");
  assert.equal((await api("POST", "/api/review/mark", { rid: rids[1], mark: "x" })).status, 400);
  assert.equal((await api("POST", "/api/review/mark", { rid: "zz", mark: "approved" })).status, 400);
  assert.equal((await api("POST", "/api/review/mark", { rid: "0123abcd", mark: "approved" })).status, 404);
  assert.equal((await api("POST", "/api/review/mark", { rid: rids[0], mark: "rejected" })).status, 404, "処理済み節の案は対象外");
  assert.equal(readStoreFile(store, "REVIEW.md"), before);
});

test("setMarkInText：CRLF や本文中の似た行があっても見出しの印だけを変える", () => {
  const text = [
    "## 未処理",
    "- [ ] r:0123abcd 追加 (2026-11-28) <!-- h:abcd -->\r",
    "  - [ ] r:0123abcd 追加 (2026-11-28) という文字列を含む本文\r",
    "",
    "## 処理済み",
  ].join("\n");
  const next = setMarkInText(text, "0123abcd", "approved");
  const lines = next.split("\n");
  assert.equal(lines[1], "- [x] r:0123abcd 追加 (2026-11-28) <!-- h:abcd -->\r");
  assert.equal(lines[2], "  - [ ] r:0123abcd 追加 (2026-11-28) という文字列を含む本文\r");
  assert.equal(setMarkInText(next, "0123abcd", "approved"), next, "同じ印なら変えない");
});
