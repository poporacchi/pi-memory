/**
 * Phase 3 受け入れ条件：夜間蒸留は REVIEW.md に反映案だけを出し、MEMORY.md を変えない。
 * 提出の形式・中身が検証を通らなければ何も書かない（形式崩れは失敗として台帳に残る）。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildMaterials, recordDistillFailure, submitProposals, validateSubmission } from "../src/distill.ts";
import { Ledger } from "../src/ledger.ts";
import { forget, note } from "../src/ops.ts";
import { parseReview } from "../src/review.ts";
import { NOW, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

const DATE = "2026-11-28";
const MEMORY = "# 長期記憶\n\n- 駐車場は第二駐車場 <!-- c:bbbbbbbb -->\n";

function setup() {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", MEMORY);
  const idx = openIndex(dir);
  const a = note(idx, "駐車場が地下に変わった", 7, NOW, undefined, "user_stated");
  const b = note(idx, "山田さんは木曜午後が外来", 5, NOW, undefined, "user_stated");
  const c = note(idx, "忘れるべきメモ", 2, NOW);
  forget(idx, `c:${c.id}`, "", NOW);
  return { dir, idx, a, b, c };
}

test("材料：対象日の日次ノート（忘却済みを除く）、MEMORY.md、台帳の要約（importance 分布）を含む", () => {
  const { idx, a, b, c } = setup();
  const m = buildMaterials(idx, DATE, 60_000)!;
  assert.match(m.text, new RegExp(`\\[c:${a.id}\\] imp:7 \\(user_stated\\) 09:30 駐車場が地下に変わった`));
  assert.match(m.text, new RegExp(`\\[c:${b.id}\\]`));
  assert.doesNotMatch(m.text, new RegExp(`忘れるべきメモ`));
  assert.match(m.text, /\[c:bbbbbbbb\] \(出典不明\) 駐車場は第二駐車場/, "台帳の導入前からある項目は出典不明");
  assert.match(m.text, /importance の分布（全体）: 1:0 2:1 3:0 4:0 5:1 6:0 7:1/);
  assert.equal(buildMaterials(idx, "2026-01-01", 60_000), undefined, "日次ノートが無い日は材料なし");
});

test("材料が上限を超えるときは古い方を省き、その件数を示す", () => {
  const { idx } = setup();
  const m = buildMaterials(idx, DATE, 40)!;
  assert.match(m.text, /古い \d+件は省略/);
});

test("正しい提出は REVIEW.md の未処理節に入り、MEMORY.md は変わらない。台帳に distill(ok) が残る", () => {
  const { dir, idx, a, b } = setup();
  const rids = submitProposals(idx, DATE, "test-model", {
    proposals: [
      { kind: "replace", target: "c:bbbbbbbb", sources: [`c:${a.id}`], body: "駐車場は地下駐車場" },
      { kind: "add", sources: [b.id], body: "山田さんの外来は木曜午後" },
    ],
    note: "importance は 5〜7 に寄っている",
  });
  assert.equal(rids.length, 2);
  assert.equal(readStoreFile(dir, "MEMORY.md"), MEMORY);
  const ps = parseReview(readStoreFile(dir, "REVIEW.md"));
  assert.deepEqual(ps.map((p) => [p.kind, p.target, p.sources]), [
    ["replace", "bbbbbbbb", [a.id]],
    ["add", undefined, [b.id]],
  ]);
  assert.match(readStoreFile(dir, "REVIEW.md"), /> 蒸留メモ（2026-11-28）: importance は 5〜7 に寄っている/);
  const ev = new Ledger(dir).events().find((e) => e.ev === "distill")!;
  assert.ok(ev.ev === "distill" && ev.status === "ok" && ev.proposals === 2 && ev.model === "test-model");
});

test("検証を通らない提出は、理由を返して何も書かない", () => {
  const { dir, idx, a } = setup();
  const bad = [
    { proposals: [{ kind: "add", sources: [], body: "根拠なし" }] },
    { proposals: [{ kind: "replace", target: "c:00000000", sources: [a.id], body: "対象なし" }] },
    { proposals: [{ kind: "add", sources: ["c:99999999"], body: "存在しない根拠" }] },
    { proposals: [{ kind: "add", sources: [a.id], body: `鍵 ${"ghp"}_${"a".repeat(36)}` }] },
    { proposals: [{ kind: "add", sources: [a.id], body: "" }] },
    { proposals: "壊れた形" },
  ];
  for (const sub of bad) {
    assert.throws(() => validateSubmission(idx, sub as never), /提出を受け付けませんでした/);
    assert.throws(() => submitProposals(idx, DATE, "m", sub as never));
  }
  assert.ok(!existsSync(join(dir, "REVIEW.md")), "REVIEW.md は作られない");
  assert.ok(!new Ledger(dir).events().some((e) => e.ev === "distill"));
});

test("空の提出（反映すべきものなし）は empty として記録する。失敗は failed として記録できる", () => {
  const { dir, idx } = setup();
  assert.deepEqual(submitProposals(idx, DATE, "m", { proposals: [] }), []);
  recordDistillFailure(idx, DATE, "m", "提出なしで終了（exit 0）");
  const statuses = new Ledger(dir).events().flatMap((e) => (e.ev === "distill" ? [e.status] : []));
  assert.deepEqual(statuses, ["empty", "failed"]);
});

test("同じ根拠に対する「追加」と「置換」の重複は受け付けない（何も書かない）。根拠が別なら通る", () => {
  const { dir, idx, a, b } = setup();
  const dup = {
    proposals: [
      { kind: "add" as const, sources: [a.id], body: "駐車場は地下駐車場" },
      { kind: "replace" as const, target: "bbbbbbbb", sources: [a.id], body: "駐車場は地下駐車場" },
    ],
  };
  assert.throws(() => submitProposals(idx, DATE, "m", dup), new RegExp(`同じ根拠 c:${a.id}`));
  assert.ok(!existsSync(join(dir, "REVIEW.md")));
  const ok = {
    proposals: [
      { kind: "add" as const, sources: [b.id], body: "山田さんは木曜午後が外来" },
      { kind: "replace" as const, target: "bbbbbbbb", sources: [a.id], body: "駐車場は地下駐車場" },
    ],
  };
  assert.equal(submitProposals(idx, DATE, "m", ok).length, 2);
});

test("根拠がフラッシュの囲み（複数の事実を含む）なら、追加と置換が同じ根拠でも受け付ける", async () => {
  const { idx } = setup();
  const { flushTurns } = await import("../src/flush.ts");
  const f = flushTurns(
    idx,
    [
      { entryId: "u1", role: "user", text: "駐車場は地下に変わった。あと山田さんの外来は木曜午後" },
      { entryId: "a1", role: "assistant", text: "了解です" },
    ],
    NOW,
  )!;
  const rids = submitProposals(idx, DATE, "m", {
    proposals: [
      { kind: "replace", target: "bbbbbbbb", sources: [f.id], body: "駐車場は地下駐車場" },
      { kind: "add", sources: [f.id], body: "山田さんの外来は木曜午後" },
    ],
  });
  assert.equal(rids.length, 2);
});
