/**
 * ストア直下の settings.json（§19・§21 の決定：設定は見えるファイルに置く）。
 *
 * ファイルが無い・項目が無いときは既定値を使う。接続先 URL は環境変数でも上書きできる
 * （PI_MEMORY_RERANK_URL、PI_MEMORY_EMBED_URL。環境変数が優先）。
 * 壊れた JSON は既定値で動かしつつ、例外にはせず警告を出す（検索を止めないため）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const SETTINGS_FILENAME = "settings.json";

export interface Settings {
  scoring: {
    /** 3要素スコアを並びに使うか（既定オフ。オフなら Phase 1・2 と同じ並び） */
    enabled: boolean;
    alpha: number;
    beta: number;
    gamma: number;
    /** 日次ノートの recency の半減期（日） */
    halfLifeDays: number;
    /** RRF の定数 k */
    rrfK: number;
    /** スコアを付ける候補の数（各リストの上位） */
    candidates: number;
  };
  embedding: {
    url?: string;
    model: string;
    timeoutMs: number;
    batchSize: number;
    /** 埋め込みだけで拾う候補のコサイン類似度の下限（棄権の問いで別人の記録を拾わないため） */
    minSimilarity: number;
  };
  rerank: { url?: string; model?: string; candidates: number; timeoutMs: number };
  links: { enabled: boolean; maxPerEntry: number; minSimilarity: number };
  review: { maxPending: number; maxAgeDays: number };
  distill: {
    model: string;
    maxInputChars: number;
    /** この日数より長く参照されていない MEMORY.md の項目を、常駐の見直し（降格候補）として材料に挙げる */
    demoteAfterDays: number;
  };
  compaction: {
    /** 要約へ渡す発言を伏字化する（既定オン） */
    redactSummary: boolean;
    /** compaction 直前に保存ターンを1回挿入する（§7.1 の2、既定オフ） */
    saveTurn: boolean;
  };
  /** タスク開始時の自動検索（§6、既定オフ） */
  autoRecall: { enabled: boolean; limit: number };
}

export const DEFAULT_SETTINGS: Settings = {
  scoring: { enabled: false, alpha: 1, beta: 1, gamma: 1, halfLifeDays: 7, rrfK: 60, candidates: 30 },
  embedding: { url: undefined, model: "bge-m3", timeoutMs: 10_000, batchSize: 16, minSimilarity: 0.65 },
  rerank: { url: undefined, model: undefined, candidates: 20, timeoutMs: 10_000 },
  links: { enabled: true, maxPerEntry: 3, minSimilarity: 0.75 },
  review: { maxPending: 20, maxAgeDays: 7 },
  distill: { model: "local-flash/Qwen3.8-Flash-Next-MLX-Serve-iQ-MLX-4.7bpw", maxInputChars: 60_000, demoteAfterDays: 90 },
  compaction: { redactSummary: true, saveTurn: false },
  autoRecall: { enabled: false, limit: 2 },
};

/** 既定値に、ファイルの値を項目ごとに重ねる（未知の項目は無視する）。 */
function merge<T extends Record<string, unknown>>(base: T, over: unknown): T {
  if (!over || typeof over !== "object") return { ...base };
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    if (!(k in base)) continue;
    const b = (base as Record<string, unknown>)[k];
    out[k] = b && typeof b === "object" && !Array.isArray(b) ? merge(b as Record<string, unknown>, v) : v;
  }
  return out as T;
}

/** 設定を読む。env の URL が優先。 */
export function loadSettings(dir: string, env: NodeJS.ProcessEnv = process.env): Settings {
  let raw: unknown = {};
  const path = join(dir, SETTINGS_FILENAME);
  if (existsSync(path)) {
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      console.warn(`[pi-memory] settings.json を読めないため既定値で動きます: ${(e as Error).message}`);
    }
  }
  const s = merge(DEFAULT_SETTINGS as unknown as Record<string, unknown>, raw) as unknown as Settings;
  // 既定値の入れ子は共有しないよう、ここで複製済み（merge が新しいオブジェクトを返す）
  const rerankUrl = env.PI_MEMORY_RERANK_URL?.trim();
  if (rerankUrl) s.rerank.url = rerankUrl;
  const embedUrl = env.PI_MEMORY_EMBED_URL?.trim();
  if (embedUrl) s.embedding.url = embedUrl;
  return s;
}
