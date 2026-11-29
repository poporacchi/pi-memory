/**
 * 埋め込み（設計書 §8、§21 追補10：Ubuntu 機の CPU で bge-m3 を llama-server --embedding で常駐させる）。
 *
 * - 実行先は OpenAI 互換の POST /v1/embeddings（settings.json の embedding.url、または PI_MEMORY_EMBED_URL）。
 * - ベクトルは index.sqlite の embeddings 表に置く（索引と同じくキャッシュ。正本からいつでも作り直せる）。
 *   本文ハッシュかモデルが変わったエントリだけを計算し直す。
 * - 使えない・失敗したときは呼び出し側が BM25 のみに落とす（検索を止めない）。
 */
import { stripComments } from "./entries.ts";
import type { MemoryIndex } from "./index-db.ts";
import { bodyHash } from "./ledger.ts";

export interface EmbedConfig {
  url: string;
  model: string;
  timeoutMs: number;
  batchSize: number;
}

/** 1エントリから埋め込む文字数の上限（フラッシュの囲みなど長いもの用）。 */
const MAX_CHARS = 2000;

/** 単位ベクトルにする。 */
function normalize(v: number[]): Float32Array {
  const out = Float32Array.from(v);
  let n = 0;
  for (const x of out) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= n;
  return out;
}

/** 内積（単位ベクトル同士なのでコサイン類似度）。 */
export function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/** テキストを埋め込む。応答の形が違えば例外。 */
export async function embedTexts(cfg: EmbedConfig, texts: string[]): Promise<Float32Array[]> {
  const res = await fetch(cfg.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: texts, model: cfg.model }),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!res.ok) throw new Error(`埋め込みの HTTP ${res.status}`);
  const json = (await res.json()) as { data?: Array<{ index?: number; embedding?: number[] }> };
  if (!Array.isArray(json.data) || json.data.length !== texts.length) throw new Error("埋め込みの応答の形式が違います");
  const out = new Array<Float32Array>(texts.length);
  json.data.forEach((d, i) => {
    if (!Array.isArray(d.embedding)) throw new Error("埋め込みの応答に embedding がありません");
    out[d.index ?? i] = normalize(d.embedding);
  });
  return out;
}

function ensureTable(index: MemoryIndex): void {
  index.db.exec("CREATE TABLE IF NOT EXISTS embeddings (id TEXT PRIMARY KEY, hash TEXT, model TEXT, vec BLOB)");
}

function textOf(body: string): string {
  const t = stripComments(body).trim();
  return t.length > MAX_CHARS ? t.slice(0, MAX_CHARS) : t;
}

/**
 * 索引のエントリと埋め込み表を同期する（足りない・古いものを計算し、消えたものを除く）。
 * 戻り値は計算したエントリ数。
 */
export async function updateEmbeddings(index: MemoryIndex, cfg: EmbedConfig): Promise<number> {
  ensureTable(index);
  const rows = index.db
    .prepare("SELECT id, body FROM entries WHERE id IS NOT NULL AND forgets IS NULL")
    .all() as Array<{ id: string; body: string }>;
  const have = new Map(
    (index.db.prepare("SELECT id, hash, model FROM embeddings").all() as Array<{ id: string; hash: string; model: string }>).map(
      (r) => [r.id, r],
    ),
  );
  const current = new Set(rows.map((r) => r.id));
  const del = index.db.prepare("DELETE FROM embeddings WHERE id = ?");
  for (const id of have.keys()) if (!current.has(id)) del.run(id);

  const todo = rows
    .map((r) => ({ id: r.id, text: textOf(r.body), hash: bodyHash(r.body) }))
    .filter((r) => {
      const h = have.get(r.id);
      return r.text && (!h || h.hash !== r.hash || h.model !== cfg.model);
    });
  const ins = index.db.prepare("INSERT OR REPLACE INTO embeddings (id, hash, model, vec) VALUES (?, ?, ?, ?)");
  for (let i = 0; i < todo.length; i += cfg.batchSize) {
    const batch = todo.slice(i, i + cfg.batchSize);
    const vecs = await embedTexts(cfg, batch.map((b) => b.text));
    index.db.exec("BEGIN");
    try {
      batch.forEach((b, j) => ins.run(b.id, b.hash, cfg.model, Buffer.from(vecs[j].buffer)));
      index.db.exec("COMMIT");
    } catch (e) {
      index.db.exec("ROLLBACK");
      throw e;
    }
  }
  return todo.length;
}

/** 保存済みのベクトルを読む（モデルが一致するものだけ）。 */
export function loadVectors(index: MemoryIndex, model: string): Map<string, Float32Array> {
  ensureTable(index);
  const out = new Map<string, Float32Array>();
  for (const r of index.db.prepare("SELECT id, vec FROM embeddings WHERE model = ?").all(model) as Array<{
    id: string;
    vec: Uint8Array;
  }>) {
    const buf = r.vec;
    out.set(r.id, new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)));
  }
  return out;
}
