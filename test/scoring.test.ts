/**
 * Phase 3 受け入れ条件：
 * - 3要素スコア（と埋め込み）を有効にすると、テストセット上で検索の並びが変わり、品質が BM25 のみを下回らない
 * - 埋め込みを無効にしても（接続先が落ちていても）、BM25 のみで検索が動き、エラーにならない
 * 実際の埋め込みサーバーとの比較は PI_MEMORY_EMBED_URL があるときだけ行う。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { importancePercentile, recency, searchScored } from "../src/scoring.ts";
import { search } from "../src/search.ts";
import { DEFAULT_SETTINGS, type Settings } from "../src/settings.ts";
import { openFixture, runEval } from "./eval/evaluate.ts";

const ON: Settings = { ...DEFAULT_SETTINGS, scoring: { ...DEFAULT_SETTINGS.scoring, enabled: true } };
const NOW = new Date("2026-11-28T12:00:00");
const ids = (r: { hits: Array<{ id: string | null }> }) => r.hits.map((h) => h.id ?? "");

test("recency：日次ノートは半減期7日で減衰し、MEMORY.md は 1.0", () => {
  const daily = { path: "memory/2026-11-21.md", start: 1, end: 1, id: "x", importance: null, date: "2026-11-21", body: "12:00 x" };
  assert.ok(Math.abs(recency(daily, NOW, 7) - 0.5) < 1e-9);
  assert.equal(recency({ ...daily, path: "MEMORY.md", date: null }, NOW, 7), 1);
});

test("importance：評定の付いたエントリの中での百分位（同点は中央）。未指定は 0.5", () => {
  const index = openFixture();
  const pct = importancePercentile(index);
  assert.equal(pct(null), 0.5);
  assert.ok(pct(8) > pct(7) && pct(7) > pct(3));
  assert.ok(pct(8) <= 1 && pct(3) >= 0);
});

test("3要素スコア（埋め込みなし）はテストセットで BM25 のみを下回らず、並びが変わる", async () => {
  const bm25 = await runEval(async (idx, q) => ids(search(idx, q)));
  const scored = await runEval(async (idx, q, now) => ids(await searchScored(idx, q, ON, { now })));
  const all = (r: typeof bm25) => r.scores.find((s) => s.axis === "ALL")!;
  console.log(`BM25 のみ: 合格率 ${all(bm25).pass.toFixed(2)} MRR ${all(bm25).mrr.toFixed(2)} / 3要素: 合格率 ${all(scored).pass.toFixed(2)} MRR ${all(scored).mrr.toFixed(2)}`);
  assert.ok(all(scored).pass >= all(bm25).pass);
  assert.ok(all(scored).mrr >= all(bm25).mrr);
  const changed = bm25.results.filter((r, i) => r.ids.join() !== scored.results[i].ids.join());
  assert.ok(changed.length > 0, "並びが変わった問いがある");
});

test("3要素スコアでも忘却済み・置換済みは返さず、置換済みだけのときはフォールバックで明示する", async () => {
  const index = openFixture();
  const r = await searchScored(index, "鈴木部長", ON, { now: NOW });
  assert.ok(!ids(r).includes("c0000102"), "置換済み（台帳）は通常の結果に出ない");
  const fb = await searchScored(index, "12月10日締切", ON, { now: NOW });
  assert.ok(fb.fallback);
  assert.deepEqual(ids(fb), ["c0000102"]);
});

test("埋め込みの接続先が落ちていても、エラーにせず BM25 だけで並べ、理由を添える", async () => {
  const index = openFixture();
  const embed = { url: "http://127.0.0.1:1/v1/embeddings", model: "bge-m3", timeoutMs: 2_000, batchSize: 16 };
  const withDown = await searchScored(index, "山田先生 外来", ON, { now: NOW, embed });
  const without = await searchScored(index, "山田先生 外来", ON, { now: NOW });
  assert.ok(withDown.embedError);
  assert.deepEqual(ids(withDown), ids(without));
  const scan = await searchScored(index, "外来", ON, { now: NOW, embed });
  assert.ok(scan.hits.length > 0);
});

test("全件走査（3文字未満の語）で埋め込みもオフなら、Phase 1 と同じ並び", async () => {
  const index = openFixture();
  for (const q of ["外来", "恵子", "車 停める"]) {
    assert.deepEqual(ids(await searchScored(index, q, ON, { now: NOW })), ids(search(index, q)), q);
  }
});

const EMBED_URL = process.env.PI_MEMORY_EMBED_URL;
test("実際の埋め込み（bge-m3）を足しても、テストセットで BM25 のみを下回らない", { skip: !EMBED_URL && "PI_MEMORY_EMBED_URL が未設定" }, async () => {
  const embed = { url: EMBED_URL!, model: "bge-m3", timeoutMs: 30_000, batchSize: 16 };
  const bm25 = await runEval(async (idx, q) => ids(search(idx, q)));
  const emb = await runEval(async (idx, q, now) => ids(await searchScored(idx, q, ON, { now, embed })));
  const all = (r: typeof bm25) => r.scores.find((s) => s.axis === "ALL")!;
  console.log(`BM25 のみ: 合格率 ${all(bm25).pass.toFixed(2)} / 3要素＋埋め込み: 合格率 ${all(emb).pass.toFixed(2)} MRR ${all(emb).mrr.toFixed(2)}`);
  assert.ok(all(emb).pass >= all(bm25).pass);
  assert.ok(emb.results.some((r, i) => r.ids.join() !== bm25.results[i].ids.join()));
});
