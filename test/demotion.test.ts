/**
 * §24 追補13 の採用3：MEMORY.md の降格の運用。
 * - 上限超過時（注入の MEMORY 枠 400 トークン）、または demoteAfterDays 日より長く参照されていない項目を
 *   蒸留の材料「常駐の見直し」に挙げる
 * - 判断材料は想起回数ではなく、証拠の裏付け（根拠の状態・出典種別）。参照は search・get で返したことと作成・編集
 * - 蒸留の「常駐から外す」案は既存の削除（retire）で反映され、根拠の日次ノートは検索に残る
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMaterials, submitProposalsDetailed } from "../src/distill.ts";
import { forget, note } from "../src/ops.ts";
import { applyReview, parseReview } from "../src/review.ts";
import { search } from "../src/search.ts";
import { NOW, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

const DATE = "2026-11-28";
const DAY = 86_400_000;
const after = (days: number) => new Date(Date.now() + days * DAY);

function setup(memory = "# 長期記憶\n\n- 車は第二駐車場 <!-- c:aaaaaaaa -->\n- コーヒーはブラック <!-- c:bbbbbbbb -->\n") {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", memory);
  const idx = openIndex(dir);
  idx.sync();
  const src = note(idx, "車は地下駐車場に停めることにした", 5, NOW, undefined, "user_stated");
  return { dir, idx, src };
}

const section = (text: string) => text.split("## 常駐の見直し")[1]?.split("</distill-materials>")[0];

test("上限内で最近作られた項目だけなら「常駐の見直し」は出ない", () => {
  const { idx } = setup();
  assert.equal(section(buildMaterials(idx, DATE, 60_000, { now: after(1) })!.text), undefined);
});

test("長く参照されていない項目だけを挙げる。search・get での参照があれば挙げない", () => {
  const { idx } = setup();
  idx.touch(["aaaaaaaa"], after(100));
  const s = section(buildMaterials(idx, DATE, 60_000, { now: after(120), demoteAfterDays: 90 })!.text)!;
  assert.ok(s, "見直しの節が出る");
  assert.match(s, /90日より長く参照されていない/);
  assert.match(s, /\[c:bbbbbbbb\] 最終参照 \d{4}-\d{2}-\d{2}（12\d日前）／出典 不明／根拠: 根拠の記録なし/);
  assert.doesNotMatch(s, /c:aaaaaaaa/);
});

test("MEMORY.md が注入の上限を超えたら、最近の項目も含めて全項目を挙げる", () => {
  const items = Array.from({ length: 40 }, (_, i) => `- 記憶項目${i + 1}：利用者の作業習慣に関する長めの記述をここに置く。`);
  const { idx } = setup(`# 長期記憶\n\n${items.join("\n")}\n`);
  const s = section(buildMaterials(idx, DATE, 60_000, { now: after(1) })!.text)!;
  assert.match(s, /注入の上限を超えている（約 \d+ \/ 400 トークン）/);
  assert.equal(s.match(/^- \[c:/gm)?.length, 30, "表示は30件まで");
  assert.match(s, /（ほか 10件）/);
});

test("根拠の状態（証拠の裏付け）を添える：承認で作られた項目の根拠が忘却されたら、それが見える", () => {
  const { dir, idx, src } = setup();
  const { rids } = submitProposalsDetailed(idx, DATE, "m", {
    proposals: [{ kind: "replace", target: "aaaaaaaa", sources: [src.id], body: "車は地下駐車場", category: "fact" }],
  });
  writeStoreFile(dir, "REVIEW.md", readStoreFile(dir, "REVIEW.md").replace(`- [ ] r:${rids[0]}`, `- [x] r:${rids[0]}`));
  const id = applyReview(idx, NOW).applied[0].id!;
  let s = section(buildMaterials(idx, DATE, 60_000, { now: after(200) })!.text)!;
  assert.match(s, new RegExp(`\\[c:${id}\\] .*／出典 user_stated／根拠: c:${src.id}（有効、user_stated）`));
  note(idx, "別の日次メモ", 3, NOW, undefined, "user_stated"); // 対象日の材料が空にならないように
  forget(idx, `c:${src.id}`, "", NOW);
  s = section(buildMaterials(idx, DATE, 60_000, { now: after(200) })!.text)!;
  assert.match(s, new RegExp(`\\[c:${id}\\] .*根拠: c:${src.id}（忘却済み）`));
});

test("「常駐から外す」案は既存の削除として反映され（retire）、根拠の日次ノートは検索に残る", () => {
  const { dir, idx, src } = setup();
  assert.match(buildMaterials(idx, DATE, 60_000)!.text, /「常駐から外す：」で始めて/);
  const { rids } = submitProposalsDetailed(idx, DATE, "m", {
    proposals: [{ kind: "delete", target: "aaaaaaaa", sources: [], body: "常駐から外す：地下に移って当てはまらず、毎回の前提でもない" }],
  });
  assert.deepEqual(parseReview(readStoreFile(dir, "REVIEW.md")).map((p) => [p.kind, p.target]), [["delete", "aaaaaaaa"]]);
  writeStoreFile(dir, "REVIEW.md", readStoreFile(dir, "REVIEW.md").replace(`- [ ] r:${rids[0]}`, `- [x] r:${rids[0]}`));
  applyReview(idx, NOW);
  assert.doesNotMatch(readStoreFile(dir, "MEMORY.md"), /第二駐車場/);
  assert.deepEqual(search(idx, "地下駐車場").hits.map((h) => h.id), [src.id]);
});
