/**
 * 自前テストセットの採点器（設計書 §10、§21 追補10 の8：検索結果だけで採点する）。
 *
 * 合成の固定ストア（test/eval/fixture）を一時ディレクトリへ複製し、queries.json の各問を検索して採点する。
 * 軸ごとの合否の基準：
 * - extraction / temporal / update / speaker / adversarial：1位が expect に入っていれば合格。
 *   forbid の記録が1位なら不合格（紛らわしい誤答・古い事実・別人の記録）。
 * - multi_session（all）：expect のすべてが上位5件に入っていれば合格。
 * - abstain：上位5件に forbid の記録が1件も無ければ合格（何も返さないのが理想）。
 * 併せて hit@5（expect のどれかが上位5件）と MRR を出す。
 */
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryIndex } from "../../src/index-db.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

export interface EvalQuery {
  id: string;
  axis: string;
  query: string;
  expect: string[];
  forbid?: string[];
  all?: boolean;
}

export interface QueryResult {
  q: EvalQuery;
  ids: string[];
  pass: boolean;
  hit5: boolean;
  rr: number;
}

export interface AxisScore {
  axis: string;
  n: number;
  pass: number;
  hit5: number;
  mrr: number;
}

export type SearchFn = (index: MemoryIndex, query: string, now: Date) => Promise<string[]>;

/** テストセットを読む。 */
export function loadQueries(): { now: Date; queries: EvalQuery[] } {
  const raw = JSON.parse(readFileSync(join(HERE, "queries.json"), "utf8"));
  return { now: new Date(raw.now), queries: raw.queries };
}

/** 固定ストアを一時ディレクトリへ複製し、索引を作って開く。 */
export function openFixture(): MemoryIndex {
  const base = mkdtempSync(join(process.env.TEST_TMPDIR ?? tmpdir(), "pi-memory-eval-"));
  const dir = join(base, ".pi-memory");
  cpSync(join(HERE, "fixture"), dir, { recursive: true });
  const index = new MemoryIndex(dir);
  index.sync();
  return index;
}

/** 1問を採点する。 */
export function judge(q: EvalQuery, ids: string[]): QueryResult {
  const top5 = ids.slice(0, 5);
  const first = ids[0];
  const forbid = new Set(q.forbid ?? []);
  const rank = ids.findIndex((id) => q.expect.includes(id));
  const rr = rank >= 0 ? 1 / (rank + 1) : 0;
  const hit5 = q.expect.some((id) => top5.includes(id));
  let pass: boolean;
  if (q.axis === "abstain") pass = !top5.some((id) => forbid.has(id));
  else if (q.all) pass = q.expect.every((id) => top5.includes(id));
  else pass = !!first && q.expect.includes(first) && !forbid.has(first);
  return { q, ids: top5, pass, hit5, rr };
}

/** 軸ごとに集計する（最後に全体の行を付ける）。 */
export function summarize(results: QueryResult[]): AxisScore[] {
  const axes = [...new Set(results.map((r) => r.q.axis))];
  const score = (axis: string, rs: QueryResult[]): AxisScore => ({
    axis,
    n: rs.length,
    pass: rs.filter((r) => r.pass).length / rs.length,
    hit5: rs.filter((r) => r.q.axis !== "abstain").length
      ? rs.filter((r) => r.q.axis !== "abstain" && r.hit5).length / rs.filter((r) => r.q.axis !== "abstain").length
      : NaN,
    mrr: rs.filter((r) => r.q.axis !== "abstain").length
      ? rs.filter((r) => r.q.axis !== "abstain").reduce((s, r) => s + r.rr, 0) / rs.filter((r) => r.q.axis !== "abstain").length
      : NaN,
  });
  return [...axes.map((a) => score(a, results.filter((r) => r.q.axis === a))), score("ALL", results)];
}

/** テストセット全体を1つの検索方式で採点する。 */
export async function runEval(search: SearchFn, index = openFixture()): Promise<{ results: QueryResult[]; scores: AxisScore[] }> {
  const { now, queries } = loadQueries();
  const results: QueryResult[] = [];
  for (const q of queries) results.push(judge(q, await search(index, q.query, now)));
  return { results, scores: summarize(results) };
}
