/**
 * 自前テストセットで検索方式を比べる（重み・閾値を変えるときの物差し）。
 *
 * 使い方: node bin/eval.ts [--verbose]
 *   - 埋め込み：PI_MEMORY_EMBED_URL があれば「埋め込みあり」の行を足す
 *   - 再ランク：PI_MEMORY_RERANK_URL があれば「再ランクあり」の行を足す
 */
import { search } from "../src/search.ts";
import { type AxisScore, runEval, type SearchFn } from "../test/eval/evaluate.ts";

const verbose = process.argv.includes("--verbose");

const modes: Array<[string, SearchFn]> = [
  ["BM25 のみ（Phase 1 の方式）", async (idx, q) => search(idx, q).hits.map((h) => h.id ?? "")],
];

/** 実行時に有効な追加の方式を足す（scoring.ts ができたら読み込む）。 */
async function extraModes(): Promise<Array<[string, SearchFn]>> {
  try {
    const m = await import("../src/scoring.ts");
    return m.evalModes(process.env);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw e;
    return [];
  }
}

function fmt(s: AxisScore): string {
  const p = (x: number) => (Number.isNaN(x) ? "  -  " : x.toFixed(2).padStart(5));
  return `${s.axis.padEnd(14)} n=${String(s.n).padStart(2)}  合格率 ${p(s.pass)}  hit@5 ${p(s.hit5)}  MRR ${p(s.mrr)}`;
}

for (const [name, fn] of [...modes, ...(await extraModes())]) {
  const { results, scores } = await runEval(fn);
  console.log(`\n## ${name}`);
  for (const s of scores) console.log(fmt(s));
  if (verbose) {
    for (const r of results.filter((x) => !x.pass)) {
      console.log(`  × ${r.q.id} [${r.q.axis}] 「${r.q.query}」 → ${r.ids.join(" ") || "（0件）"}  期待 ${r.q.expect.join(" ") || "なし"}`);
    }
  }
}
