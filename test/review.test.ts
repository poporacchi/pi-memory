/**
 * Phase 3 受け入れ条件：
 * - 承認前に MEMORY.md が変わらないこと。承認した項目だけが、その内容どおりに反映されること
 * - 承認滞留の警告が、閾値を超えた状態で出ること
 * 削除は retire（精選から外す）であり、根拠の日次ノートは検索に残ること（§21 追補10 の3）
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInjection } from "../src/inject.ts";
import { Ledger } from "../src/ledger.ts";
import { note } from "../src/ops.ts";
import { appendProposals, applyReview, parseReview, pendingStats, stalenessWarning } from "../src/review.ts";
import { search } from "../src/search.ts";
import { withLock } from "../src/store.ts";
import { NOW, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

const MEMORY = "# 長期記憶\n\n- 利用者は日本語を好む <!-- c:aaaaaaaa -->\n- 駐車場は第二駐車場 <!-- c:bbbbbbbb -->\n- 古い習慣 <!-- c:cccccccc -->\n";

function setup() {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", MEMORY);
  const idx = openIndex(dir);
  idx.sync();
  const src = note(idx, "駐車場は地下駐車場に変わった", undefined, NOW);
  const rids = withLock(dir, () =>
    appendProposals(
      dir,
      [
        { kind: "add", sources: [src.id], body: "通院は火曜日の午前" },
        { kind: "replace", target: "bbbbbbbb", sources: [src.id], body: "駐車場は地下駐車場" },
        { kind: "delete", target: "cccccccc", sources: [], body: "最近は当てはまらない" },
        { kind: "add", sources: [], body: "却下される案" },
      ],
      "2026-11-28",
      (x) => idx.idInUse(x),
    ),
  );
  return { dir, idx, rids, src };
}

/** REVIEW.md の指定した案の状態欄を書き換える（人間の操作の代わり）。 */
function mark(dir: string, rid: string, m: "x" | "-"): void {
  writeStoreFile(dir, "REVIEW.md", readStoreFile(dir, "REVIEW.md").replace(`- [ ] r:${rid}`, `- [${m}] r:${rid}`));
}

test("蒸留の案は REVIEW.md の未処理節に入り、MEMORY.md は変わらない", () => {
  const { dir } = setup();
  assert.equal(readStoreFile(dir, "MEMORY.md"), MEMORY);
  const ps = parseReview(readStoreFile(dir, "REVIEW.md"));
  assert.deepEqual(ps.map((p) => [p.kind, p.status, p.target]), [
    ["add", "pending", undefined],
    ["replace", "pending", "bbbbbbbb"],
    ["delete", "pending", "cccccccc"],
    ["add", "pending", undefined],
  ]);
});

test("何も承認しなければ /memory review は何も変えない", () => {
  const { dir, idx } = setup();
  const before = readStoreFile(dir, "REVIEW.md");
  const r = applyReview(idx, NOW);
  assert.deepEqual([r.applied, r.rejected], [[], []]);
  assert.equal(readStoreFile(dir, "MEMORY.md"), MEMORY);
  assert.equal(readStoreFile(dir, "REVIEW.md"), before);
});

test("承認した案だけを、承認時点の記載どおりに反映する。却下した案と未処理の案は反映しない", () => {
  const { dir, idx, rids } = setup();
  // 追加案を承認前に書き換える
  writeStoreFile(dir, "REVIEW.md", readStoreFile(dir, "REVIEW.md").replace("  通院は火曜日の午前", "  通院は毎週火曜日の午前"));
  mark(dir, rids[0], "x");
  mark(dir, rids[1], "x");
  mark(dir, rids[2], "x");
  mark(dir, rids[3], "-");
  const r = applyReview(idx, NOW);
  assert.equal(r.applied.length, 3);
  assert.deepEqual(r.rejected, [rids[3]]);
  assert.deepEqual(r.failed, []);

  const mem = readStoreFile(dir, "MEMORY.md");
  assert.match(mem, /- 通院は毎週火曜日の午前 <!-- c:[0-9a-f]{8} -->/, "書き換えた後の本文で反映");
  assert.match(mem, /- 利用者は日本語を好む <!-- c:aaaaaaaa -->\n- 駐車場は地下駐車場 <!-- c:[0-9a-f]{8} -->\n/, "置換は同じ位置");
  assert.doesNotMatch(mem, /第二駐車場|古い習慣|却下される案/);

  const ledger = new Ledger(dir);
  const reviews = ledger.events().filter((e) => e.ev === "review");
  const addEv = reviews.find((e) => e.ev === "review" && e.review === rids[0])!;
  assert.ok(addEv.ev === "review" && addEv.edited === true && addEv.proposal_hash !== addEv.applied_hash, "書き換えを台帳に残す");
  const repEv = reviews.find((e) => e.ev === "review" && e.review === rids[1])!;
  assert.ok(repEv.ev === "review" && repEv.edited === false);
  const st = ledger.state();
  assert.equal(st.get("bbbbbbbb")!.invalidated_by, repEv.ev === "review" ? repEv.result : "");
  assert.ok(st.get("cccccccc")!.retired && !st.get("cccccccc")!.forgotten_at, "削除は retire で forget ではない");

  const ps = parseReview(readStoreFile(dir, "REVIEW.md"));
  assert.deepEqual(ps, [], "処理した案は処理済み節へ移る");
  assert.match(readStoreFile(dir, "REVIEW.md"), /## 処理済み[\s\S]*r:[0-9a-f]{8} 追加 .*（反映 2026-11-28 → c:/);
  assert.match(readStoreFile(dir, "REVIEW.md"), /（却下 2026-11-28）/);

  const diff = idx.sync({ full: true }).diff;
  assert.deepEqual([diff.added, diff.edited, diff.missing], [[], [], []], "反映は差分検出に余計な報告を出さない");
});

test("削除（retire）しても、根拠になった日次ノートの原文は検索に残る", () => {
  const { dir, idx, rids, src } = setup();
  mark(dir, rids[1], "x");
  applyReview(idx, NOW);
  assert.deepEqual(search(idx, "地下駐車場に変わった").hits.map((h) => h.id), [src.id]);
});

test("対象が MEMORY.md に無い置換・削除は反映せず、未処理のまま残して理由を返す", () => {
  const { dir, idx, rids } = setup();
  writeStoreFile(dir, "MEMORY.md", MEMORY.replace(/- 古い習慣.*\n/, ""));
  mark(dir, rids[2], "x");
  const r = applyReview(idx, NOW);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0].reason, /c:cccccccc が MEMORY.md にありません/);
  assert.ok(parseReview(readStoreFile(dir, "REVIEW.md")).some((p) => p.rid === rids[2]));
});

test("滞留の警告：件数か経過日数が閾値を超えたら出る。注入にも1行入り、予算内に収まる", () => {
  const { dir } = setup();
  assert.equal(pendingStats(dir).count, 4);
  const limits = { maxPending: 20, maxAgeDays: 7 };
  assert.equal(stalenessWarning(dir, limits, new Date(2026, 10, 30)), undefined);
  const old = stalenessWarning(dir, limits, new Date(2026, 11, 6));
  assert.match(old!, /未処理の反映案が 4件.*8日経過/);
  assert.match(stalenessWarning(dir, { maxPending: 3, maxAgeDays: 7 }, new Date(2026, 10, 29))!, /4件/);
  const inj = buildInjection(dir, new Set(), old)!;
  assert.match(inj.text.split("\n")[1], /未処理の反映案/);
  assert.ok(inj.tokens <= 600);
});
