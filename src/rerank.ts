/**
 * BM25 上位候補への cross-encoder 再ランク（設計書 §8・§16 追補5、Phase 2 の任意要素）。
 *
 * - 実行先は環境変数 PI_MEMORY_RERANK_URL（POST /v1/rerank 互換。llama.cpp・TEI・Jina 形式の応答を読む）。
 *   未設定ならオフで、検索は search() そのもの（Phase 1 と同一の結果）になる。
 * - 想定モデルは bge-reranker-v2-m3 系。推論用マシンの llama-server（--reranking、:11238）を想定する。
 * - 失敗しても検索は止めず、BM25 順のまま返して理由を添える。
 */
import type { MemoryIndex } from "./index-db.ts";
import { type SearchScope, DEFAULT_LIMIT, search, type SearchResult } from "./search.ts";

export interface RerankConfig {
  url: string;
  model?: string;
  /** 再ランクにかける BM25 上位候補の数 */
  candidates: number;
  timeoutMs: number;
}

/** 環境変数から設定を読む。URL が無ければ undefined（オフ）。 */
export function rerankConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RerankConfig | undefined {
  const url = env.PI_MEMORY_RERANK_URL?.trim();
  if (!url) return undefined;
  return {
    url,
    model: env.PI_MEMORY_RERANK_MODEL?.trim() || undefined,
    candidates: Number(env.PI_MEMORY_RERANK_CANDIDATES) || 20,
    timeoutMs: Number(env.PI_MEMORY_RERANK_TIMEOUT_MS) || 10_000,
  };
}

/** 応答から「文書の番号 → スコア」を読む。形式が違えば例外。 */
export function parseRerankResponse(json: unknown, n: number): number[] {
  const list = Array.isArray(json) ? json : (json as { results?: unknown })?.results;
  if (!Array.isArray(list)) throw new Error("再ランクの応答に results がありません");
  const scores = new Array<number>(n).fill(Number.NEGATIVE_INFINITY);
  for (const r of list as Array<{ index?: unknown; relevance_score?: unknown; score?: unknown }>) {
    const i = Number(r.index);
    const s = Number(r.relevance_score ?? r.score);
    if (!Number.isInteger(i) || i < 0 || i >= n || !Number.isFinite(s)) {
      throw new Error("再ランクの応答の形式が違います");
    }
    scores[i] = s;
  }
  return scores;
}

/** 再ランクの API を呼び、各文書のスコアを返す。 */
export async function rerankScores(cfg: RerankConfig, query: string, documents: string[]): Promise<number[]> {
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, documents, top_n: documents.length, ...(cfg.model ? { model: cfg.model } : {}) }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseRerankResponse(await res.json(), documents.length);
}

/**
 * 検索する。cfg が無ければ search() をそのまま返す（Phase 1 と同一）。
 * cfg があれば BM25（または全件走査）の上位候補を取り、再ランクで並べ替えて上位 limit 件にする。
 */
export async function searchWithRerank(
  index: MemoryIndex,
  query: string,
  cfg: RerankConfig | undefined,
  limit = DEFAULT_LIMIT,
  scope: SearchScope = "all",
): Promise<SearchResult> {
  if (!cfg) return search(index, query, limit, scope);
  const base = search(index, query, Math.max(limit, cfg.candidates), scope);
  const trim = (r: SearchResult): SearchResult => ({ ...r, hits: r.hits.slice(0, limit) });
  if (base.hits.length <= 1) return trim(base);
  try {
    const scores = await rerankScores(cfg, query, base.hits.map((h) => h.body));
    const order = base.hits.map((h, i) => ({ h, s: scores[i], i })).sort((a, b) => b.s - a.s || a.i - b.i);
    return { ...base, hits: order.slice(0, limit).map((o) => o.h), reranked: true };
  } catch (e) {
    return { ...trim(base), rerankError: (e as Error).message };
  }
}
