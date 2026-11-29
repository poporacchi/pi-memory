/**
 * §24 追補13 の採用4：search の scope 引数（curated／raw／all、既定 all）。
 * - curated＝精選（MEMORY.md と people/）、raw＝原文（日次ノート）
 * - 結果に出所（精選／原文）と出典の種別を付ける
 * - 無効化済みの扱い（既定で隠し、有効な記録が0件のときだけ印つき）は変えない
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { note } from "../src/ops.ts";
import { searchScored } from "../src/scoring.ts";
import { formatSearch, parseScope, search } from "../src/search.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";
import { NOW, makeStore, openIndex, writeStoreFile } from "./helpers.ts";

function setup() {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "# 長期記憶\n\n- 駐車場は地下駐車場 <!-- c:aaaaaaaa -->\n");
  writeStoreFile(dir, "people/INDEX.md", "- 山田：駐車場の管理人 <!-- c:cccccccc -->\n");
  const idx = openIndex(dir);
  idx.sync();
  const raw = note(idx, "駐車場が地下に変わった", 5, NOW, undefined, "user_stated");
  const guess = note(idx, "駐車場はたぶん混む", 2, NOW);
  return { dir, idx, raw, guess };
}

const ids = (r: { hits: Array<{ id: string | null }> }) => r.hits.map((h) => h.id).sort();

test("scope：curated は MEMORY.md と people/、raw は日次ノート、all（既定）は全体", () => {
  const { idx, raw, guess } = setup();
  assert.deepEqual(ids(search(idx, "駐車場", 10, "curated")), ["aaaaaaaa", "cccccccc"]);
  assert.deepEqual(ids(search(idx, "駐車場", 10, "raw")), [raw.id, guess.id].sort());
  assert.deepEqual(ids(search(idx, "駐車場", 10)), ["aaaaaaaa", "cccccccc", raw.id, guess.id].sort());
  assert.deepEqual(ids(search(idx, "駐車", 10, "raw")).length, 2, "全件走査（3文字未満）でも範囲が効く");
});

test("scope の指定を検査する（省略は all）", () => {
  assert.equal(parseScope(undefined), "all");
  assert.equal(parseScope("raw"), "raw");
  assert.throws(() => parseScope("memory"), /scope は curated \/ raw \/ all/);
});

test("結果に出所（精選／原文）と出典の種別を付け、範囲を見出しに示す", () => {
  const { dir, idx, raw, guess } = setup();
  const typeOf = (id: string) => idx.ledger.state().get(id)?.source_type;
  const all = formatSearch(search(idx, "駐車場", 10), undefined, typeOf);
  assert.match(all, new RegExp(`\\[c:${raw.id}\\] \\(原文・user_stated\\)`));
  assert.match(all, new RegExp(`\\[c:${guess.id}\\] \\(原文・inferred\\)`));
  assert.match(all, /\[c:aaaaaaaa\] \(精選・種別不明\)/, "台帳導入前の項目は種別不明");
  assert.doesNotMatch(all, /範囲:/);
  assert.match(formatSearch(search(idx, "駐車場", 10, "curated"), undefined, typeOf), /範囲: 精選\): 2件/);
  void dir;
});

test("無効化済みの扱いは範囲の中でも現行どおり（有効が0件のときだけ印つきで返す）", () => {
  const { idx, raw } = setup();
  const n = note(idx, "駐車場は屋上に変わった", 5, NOW, `c:${raw.id}`, "user_stated");
  const hidden = search(idx, "地下に変わった", 10, "raw");
  assert.equal(hidden.fallback, true);
  assert.deepEqual(hidden.hits.map((h) => [h.id, h.invalidatedBy]), [[raw.id, n.id]]);
  assert.equal(search(idx, "地下に変わった", 10, "curated").total, 0, "範囲外の無効化済みは返さない");
  assert.deepEqual(ids(search(idx, "変わった", 10, "raw")), [n.id], "有効な記録があれば無効化済みは隠す");
});

test("3要素スコアの経路でも scope が効く", async () => {
  const { idx } = setup();
  const on = { ...DEFAULT_SETTINGS, scoring: { ...DEFAULT_SETTINGS.scoring, enabled: true } };
  const r = await searchScored(idx, "駐車場", on, { scope: "curated", limit: 10 });
  assert.deepEqual(ids(r), ["aaaaaaaa", "cccccccc"]);
  assert.equal(r.scope, "curated");
});
