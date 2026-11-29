/**
 * 3要素スコア（設計書 §8、§21 追補10 の4〜7）。
 *
 *   score = α·recency + β·importance + γ·relevance
 *
 * - 候補：BM25（または全件走査）の結果。ストア全体には付けない。
 *   BM25 が0件のときだけ、埋め込みの上位（類似度の下限以上）を候補にする（言い換えの救済）。
 *   BM25 の結果があるときに埋め込みの候補を足すと、語の AND が効かなくなり、別人・別の話題の記録が混ざる
 *   （テストセットの話者帰属・棄権で実測。§21 追補10 への変更提案として報告）。埋め込みは並べ替えにだけ使う。
 * - relevance：各リスト（BM25、埋め込み、再ランク）の順位から RRF（Σ 1/(k+順位)）を求め、
 *   理論上の最大値（有効なリスト数 /(k+1)）で割って 0〜1 にする（順位由来の正規化）。
 *   全件走査（3文字未満の語）では BM25 の順位が無いので、埋め込みの順位だけを使う。
 *   埋め込みもオフなら Phase 1 と同じ並びのまま返す。
 * - recency：日次ノートは 0.5^(経過日数/半減期)、MEMORY.md・people/ は 1.0。
 * - importance：評定の付いたエントリの中での百分位（相対順位）。未指定は 0.5。
 * - 忘却済み・置換済みの除外と §16 のフォールバックは search() と同じ。
 * - 埋め込み・再ランクが失敗したら、その理由を添えて使えるリストだけで続ける（検索を止めない）。
 */
import { cosine, type EmbedConfig, embedTexts, loadVectors, updateEmbeddings } from "./embed.ts";
import type { IndexedEntry, MemoryIndex } from "./index-db.ts";
import { type RerankConfig, rerankScores } from "./rerank.ts";
import { DEFAULT_LIMIT, originOf, search, type SearchScope, splitTerms, type SearchResult } from "./search.ts";
import { DEFAULT_SETTINGS, type Settings } from "./settings.ts";

export interface ScoredResult extends SearchResult {
  scored?: boolean;
  embedError?: string;
  /** 1位から順の内訳（評価・調整用） */
  breakdown?: Array<{ id: string; recency: number; importance: number; relevance: number; score: number }>;
}

export interface ScoreOptions {
  now?: Date;
  embed?: EmbedConfig;
  rerank?: RerankConfig;
  limit?: number;
  /** 検索の範囲（§24 追補13 の採用4。省略は all） */
  scope?: SearchScope;
}

const DAY = 86_400_000;

/** エントリの日時（日次ノートの日付＋本文先頭の HH:MM）。日次ノート以外は undefined。 */
function entryTime(e: IndexedEntry): Date | undefined {
  if (!e.date) return undefined;
  const hm = /^(?:\[flush )?(\d{1,2}):(\d{2})/.exec(e.body);
  return new Date(`${e.date}T${hm ? `${hm[1].padStart(2, "0")}:${hm[2]}` : "12:00"}:00`);
}

export function recency(e: IndexedEntry, now: Date, halfLifeDays: number): number {
  const t = entryTime(e);
  if (!t) return 1;
  const days = Math.max(0, (now.getTime() - t.getTime()) / DAY);
  return 0.5 ** (days / halfLifeDays);
}

/** importance の百分位を求める関数（評定の付いたエントリ全体での相対順位。同点は中央）。 */
export function importancePercentile(index: MemoryIndex): (imp: number | null) => number {
  const vals = (index.db.prepare("SELECT importance FROM entries WHERE importance IS NOT NULL AND forgets IS NULL").all() as Array<{
    importance: number;
  }>).map((r) => r.importance);
  return (imp) => {
    if (imp === null || imp === undefined || vals.length === 0) return 0.5;
    const below = vals.filter((v) => v < imp).length;
    const equal = vals.filter((v) => v === imp).length;
    return (below + equal / 2) / vals.length;
  };
}

function rowsByIds(index: MemoryIndex, ids: string[]): Map<string, IndexedEntry> {
  if (ids.length === 0) return new Map();
  const rows = index.db
    .prepare(
      `SELECT path, start_line AS start, end_line AS end, id, importance, date, body FROM entries
       WHERE forgets IS NULL AND id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as unknown as IndexedEntry[];
  return new Map(rows.map((r) => [r.id!, r]));
}

/** 埋め込みの順位リスト（類似度の下限以上、隠す ID を除く）。 */
async function embeddingList(index: MemoryIndex, query: string, cfg: EmbedConfig, minSim: number, n: number): Promise<string[]> {
  await updateEmbeddings(index, cfg);
  const [qv] = await embedTexts(cfg, [query]);
  const hidden = index.hiddenIds();
  const tomb = new Set(
    (index.db.prepare("SELECT id FROM entries WHERE forgets IS NOT NULL AND id IS NOT NULL").all() as Array<{ id: string }>).map((r) => r.id),
  );
  return [...loadVectors(index, cfg.model)]
    .filter(([id]) => !hidden.has(id) && !tomb.has(id))
    .map(([id, v]) => ({ id, s: cosine(qv, v) }))
    .filter((x) => x.s >= minSim)
    .sort((a, b) => b.s - a.s)
    .slice(0, n)
    .map((x) => x.id);
}

/** 3要素スコアで検索する。 */
export async function searchScored(index: MemoryIndex, query: string, settings: Settings, opts: ScoreOptions = {}): Promise<ScoredResult> {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const sc = settings.scoring;
  if (splitTerms(query).length === 0) throw new Error("search には query が必要です");

  const scope = opts.scope ?? "all";
  const inScope = (path: string) =>
    scope === "all" || (scope === "raw" ? originOf(path) === "原文" : originOf(path) === "精選");
  const lex = search(index, query, Math.max(limit, sc.candidates), scope);
  const lexical = lex.fallback ? [] : lex.hits.flatMap((h) => (h.id ? [h.id] : []));
  const lexRanked = lex.mode === "fts" && lexical.length > 0;

  let emb: string[] = [];
  let embedError: string | undefined;
  if (opts.embed) {
    try {
      emb = await embeddingList(index, query, opts.embed, lexical.length > 0 ? -1 : settings.embedding.minSimilarity, lexical.length > 0 ? 10_000 : sc.candidates);
    } catch (e) {
      embedError = (e as Error).message;
    }
  }
  const embOk = !!opts.embed && !embedError;
  // 全件走査で埋め込みも使えなければ、Phase 1 と同じ並びのまま返す
  if (!lexRanked && !embOk) return { ...lex, hits: lex.hits.slice(0, limit), ...(embedError ? { embedError } : {}) };

  // BM25 の結果があるときは候補をそれに限り、埋め込みは順位（relevance）にだけ使う
  const candIds = lexical.length > 0 ? lexical : emb;
  if (lexical.length > 0) emb = emb.filter((id) => lexical.includes(id));
  if (candIds.length === 0) return { ...lex, hits: lex.hits.slice(0, limit), ...(embedError ? { embedError } : {}) };
  const rows = rowsByIds(index, candIds);
  // 埋め込みだけで拾った候補にも範囲を効かせる
  const cands = candIds.filter((id) => rows.has(id) && inScope(rows.get(id)!.path));

  const lists: string[][] = [];
  if (lexRanked) lists.push(lexical);
  if (embOk) lists.push(emb);
  let reranked = false;
  let rerankError: string | undefined;
  if (opts.rerank && cands.length > 1) {
    try {
      const scores = await rerankScores(opts.rerank, query, cands.map((id) => rows.get(id)!.body));
      lists.push(cands.map((id, i) => ({ id, s: scores[i] })).sort((a, b) => b.s - a.s).map((x) => x.id));
      reranked = true;
    } catch (e) {
      rerankError = (e as Error).message;
    }
  }

  const k = sc.rrfK;
  const maxRrf = lists.length / (k + 1);
  const pct = importancePercentile(index);
  const scored = cands.map((id) => {
    const e = rows.get(id)!;
    let rrf = 0;
    for (const l of lists) {
      const r = l.indexOf(id);
      if (r >= 0) rrf += 1 / (k + r + 1);
    }
    const relevance = maxRrf > 0 ? rrf / maxRrf : 0;
    const rec = recency(e, now, sc.halfLifeDays);
    const imp = pct(e.importance);
    return { e, id, recency: rec, importance: imp, relevance, score: sc.alpha * rec + sc.beta * imp + sc.gamma * relevance };
  });
  scored.sort((a, b) => b.score - a.score || b.relevance - a.relevance);

  return {
    mode: lex.mode,
    terms: lex.terms,
    hits: scored.slice(0, limit).map((s) => s.e),
    total: scored.length,
    scored: true,
    ...(scope !== "all" ? { scope } : {}),
    ...(reranked ? { reranked } : {}),
    ...(rerankError ? { rerankError } : {}),
    ...(embedError ? { embedError } : {}),
    breakdown: scored.slice(0, limit).map(({ id, recency, importance, relevance, score }) => ({ id, recency, importance, relevance, score })),
  };
}

/** 評価用の方式（bin/eval.ts から使う）。env に接続先があれば、その方式も足す。 */
export function evalModes(env: NodeJS.ProcessEnv): Array<[string, (index: MemoryIndex, q: string, now: Date) => Promise<string[]>]> {
  const settings: Settings = { ...DEFAULT_SETTINGS, scoring: { ...DEFAULT_SETTINGS.scoring, enabled: true } };
  const embed: EmbedConfig | undefined = env.PI_MEMORY_EMBED_URL
    ? { url: env.PI_MEMORY_EMBED_URL, model: settings.embedding.model, timeoutMs: 30_000, batchSize: 16 }
    : undefined;
  const rerank: RerankConfig | undefined = env.PI_MEMORY_RERANK_URL
    ? { url: env.PI_MEMORY_RERANK_URL, candidates: 20, timeoutMs: 30_000 }
    : undefined;
  const run = (o: ScoreOptions) => async (index: MemoryIndex, q: string, now: Date) =>
    (await searchScored(index, q, settings, { ...o, now })).hits.map((h) => h.id ?? "");
  const modes: Array<[string, (index: MemoryIndex, q: string, now: Date) => Promise<string[]>]> = [
    ["3要素スコア（埋め込みなし）", run({})],
  ];
  if (embed) modes.push(["3要素スコア＋埋め込み", run({ embed })]);
  if (rerank) modes.push(["3要素スコア＋再ランク（埋め込みなし）", run({ rerank })]);
  if (embed && rerank) modes.push(["3要素スコア＋埋め込み＋再ランク", run({ embed, rerank })]);
  return modes;
}
