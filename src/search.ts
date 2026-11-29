/**
 * memory ツールの search / get（設計書 §4・§5）。
 *
 * - 空白区切りの語を AND で検索する。
 * - 3文字以上の語だけなら FTS5（trigram）を使い、BM25 順に並べる。
 * - 3文字未満の語が1つでもあれば、FTS を使わず instr による部分一致の全件走査に切り替える
 *   （trigram で 0 件を返し「記憶にない」と誤判断させないため）。
 * - 忘却済み（墓標行または台帳の forget）のエントリと墓標行そのものは、どの経路でも結果から除く。
 * - 置換で無効になったエントリ（台帳の invalidate）も既定では除く。ただし有効な結果が0件のときに限り、
 *   無効化済みであることを明示して返す（§16 追補5 のフォールバック。forget は対象外：§19 追補8）。
 * - scope（§24 追補13 の採用4）：curated＝精選（MEMORY.md と people/）、raw＝原文（日次ノート memory/）、all＝全体（既定）。
 *   結果には出所（精選／原文）と出典の種別（source_type）を付ける。
 */
import { existsSync, readFileSync } from "node:fs";
import { ID_RE, stripComments } from "./entries.ts";
import type { IndexedEntry, MemoryIndex } from "./index-db.ts";
import { safeStorePath } from "./store.ts";

export const DEFAULT_LIMIT = 5;

/** 検索の範囲。 */
export type SearchScope = "curated" | "raw" | "all";
export const SEARCH_SCOPES: readonly SearchScope[] = ["curated", "raw", "all"];

/** 範囲を表す SQL 条件。 */
const SCOPE_SQL: Record<SearchScope, string> = {
  curated: "(e.path = 'MEMORY.md' OR e.path LIKE 'people/%')",
  raw: "e.path LIKE 'memory/%'",
  all: "1",
};

/** scope の指定を検査する（省略は all）。 */
export function parseScope(value: string | undefined): SearchScope {
  if (value === undefined || value === "") return "all";
  if (!(SEARCH_SCOPES as readonly string[]).includes(value)) {
    throw new Error(`scope は ${SEARCH_SCOPES.join(" / ")} のいずれかで指定してください: ${value}`);
  }
  return value as SearchScope;
}

/** パスが精選か原文か。 */
export function originOf(path: string): "精選" | "原文" {
  return path.startsWith("memory/") ? "原文" : "精選";
}
const MIN_FTS_CHARS = 3;
const SNIPPET_CHARS = 160;
const MAX_GET_LINES = 200;

export interface SearchHit extends IndexedEntry {
  /** 置換で無効になったエントリなら、置き換えた ID */
  invalidatedBy?: string;
}

export interface SearchResult {
  mode: "fts" | "scan";
  terms: string[];
  hits: SearchHit[];
  total: number;
  /** 有効な結果が0件で、無効化済みを返している */
  fallback?: boolean;
  /** 再ランクを適用した */
  reranked?: boolean;
  /** 再ランクに失敗して BM25 順のまま返した理由 */
  rerankError?: string;
  /** 検索の範囲（省略は all） */
  scope?: SearchScope;
}

/** 隠す ID（JSON 配列で渡す）を除く条件。墓標行そのものも除く。 */
const VISIBLE = `e.forgets IS NULL
  AND (e.id IS NULL OR e.id NOT IN (SELECT forgets FROM entries WHERE forgets IS NOT NULL))
  AND (e.id IS NULL OR e.id NOT IN (SELECT value FROM json_each(?)))`;
/** 無効化済みに限る条件（フォールバック用）。 */
const ONLY = `e.id IN (SELECT value FROM json_each(?))`;

/** 検索の絞り込み条件（SQL 断片と、そのパラメータ）。 */
interface Filter {
  sql: string;
  params: string[];
}

function visibleFilter(hidden: Iterable<string>, only?: Iterable<string>, scope: SearchScope = "all"): Filter {
  const sql = `${only ? `${VISIBLE} AND ${ONLY}` : VISIBLE} AND ${SCOPE_SQL[scope]}`;
  const params = [JSON.stringify([...hidden])];
  if (only) params.push(JSON.stringify([...only]));
  return { sql, params };
}
const COLUMNS = `e.path, e.start_line AS start, e.end_line AS end, e.id, e.importance, e.date, e.body`;

/** クエリを空白（全角空白を含む）で語に分ける。 */
export function splitTerms(query: string): string[] {
  return query.trim().split(/\s+/u).filter(Boolean);
}

/** 文字数（コードポイント単位）。 */
function charLength(s: string): number {
  return [...s].length;
}

/** FTS5 の MATCH 式（各語をフレーズとして引用し、暗黙の AND で結ぶ）。 */
function ftsExpression(terms: string[]): string {
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
}

/** 記憶を検索する（再ランクなし。再ランクは rerank.ts が外側から行う）。 */
export function search(index: MemoryIndex, query: string, limit = DEFAULT_LIMIT, scope: SearchScope = "all"): SearchResult {
  const terms = splitTerms(query);
  if (terms.length === 0) throw new Error("search には query が必要です");
  const useScan = terms.some((t) => charLength(t) < MIN_FTS_CHARS);
  const run = (f: Filter) => (useScan ? scanSearch(index, terms, limit, f) : ftsSearch(index, terms, limit, f));

  const forgotten = index.forgottenIds();
  const invalidated = index.invalidated();
  const tag = scope === "all" ? {} : { scope };
  const result = { ...run(visibleFilter([...forgotten, ...invalidated.keys()], undefined, scope)), ...tag };
  if (result.total > 0 || invalidated.size === 0) return result;

  // 有効な結果が0件のときに限り、置換で無効になったものを明示つきで返す
  const fallback = run(visibleFilter(forgotten, invalidated.keys(), scope));
  if (fallback.total === 0) return result;
  for (const h of fallback.hits) if (h.id) h.invalidatedBy = invalidated.get(h.id);
  return { ...fallback, fallback: true, ...tag };
}

function ftsSearch(index: MemoryIndex, terms: string[], limit: number, f: Filter): SearchResult {
  const from = `FROM fts JOIN entries e ON e.rid = fts.rowid WHERE fts MATCH ? AND ${f.sql}`;
  const expr = ftsExpression(terms);
  const hits = index.db
    .prepare(`SELECT ${COLUMNS} ${from} ORDER BY bm25(fts) LIMIT ?`)
    .all(expr, ...f.params, limit) as unknown as SearchHit[];
  const total = (index.db.prepare(`SELECT count(*) AS n ${from}`).get(expr, ...f.params) as { n: number }).n;
  return { mode: "fts", terms, hits, total };
}

function scanSearch(index: MemoryIndex, terms: string[], limit: number, f: Filter): SearchResult {
  const conds = terms.map(() => "instr(lower(e.body), lower(?)) > 0").join(" AND ");
  const from = `FROM entries e WHERE ${f.sql} AND ${conds}`;
  // 全件走査には関連度がないため、日次ノートの新しい順 → その他のファイルの順に並べる
  const order = "ORDER BY e.date IS NULL, e.date DESC, e.path, e.start_line";
  const hits = index.db
    .prepare(`SELECT ${COLUMNS} ${from} ${order} LIMIT ?`)
    .all(...f.params, ...terms, limit) as unknown as SearchHit[];
  const total = (index.db.prepare(`SELECT count(*) AS n ${from}`).get(...f.params, ...terms) as { n: number })
    .n;
  return { mode: "scan", terms, hits, total };
}

function snippet(body: string): string {
  const flat = body.replace(/\s*\n\s*/g, " / ");
  return charLength(flat) > SNIPPET_CHARS ? `${[...flat].slice(0, SNIPPET_CHARS).join("")}…` : flat;
}

/** 位置の表記（path:start-end）。 */
function location(e: { path: string; start: number; end: number }): string {
  return e.start === e.end ? `${e.path}:${e.start}` : `${e.path}:${e.start}-${e.end}`;
}

/** 関連の1行を返す関数（ノート間リンク。無ければ空文字）。 */
export type RelatedFn = (id: string) => string;

/** ID → 出典の種別を返す関数（不明なら undefined）。 */
export type SourceTypeFn = (id: string) => string | undefined;

/** 出所と種別の表示（例：`(原文・user_stated)`）。 */
function provenance(h: { path: string; id: string | null }, typeOf?: SourceTypeFn): string {
  const t = h.id && typeOf ? typeOf(h.id) : undefined;
  return `(${originOf(h.path)}・${t ?? "種別不明"})`;
}

const SCOPE_LABEL: Record<SearchScope, string> = { curated: "精選", raw: "原文", all: "全体" };

/**
 * 検索結果をモデル向けの文字列にする。出所（パス・行・ID、精選／原文）と出典の種別を必ず付ける。
 * related があれば各結果に関連を添える。
 */
export function formatSearch(result: SearchResult, related?: RelatedFn, typeOf?: SourceTypeFn): string {
  const rel = (id: string | null) => {
    const line = id && related ? related(id) : "";
    return line ? `\n   ${line}` : "";
  };
  const how =
    (result.mode === "fts" ? "FTS trigram" : "部分一致の全件走査") +
    (result.reranked ? "＋再ランク" : "") +
    (result.scope && result.scope !== "all" ? `、範囲: ${SCOPE_LABEL[result.scope]}` : "");
  const warn = result.rerankError ? `\n（再ランクに失敗したため BM25 順: ${result.rerankError}）` : "";
  if (result.fallback) {
    const head = `検索「${result.terms.join(" ")}」(${how}): 有効な記録は0件。置換で無効になった古い記録が ${result.total}件ある（現在の事実として扱わないこと）`;
    const lines = result.hits.map((h, i) => {
      const by = h.invalidatedBy ? ` → c:${h.invalidatedBy} に置換` : "";
      return `${i + 1}. [無効化済み${by}] ${location(h)} [c:${h.id}] ${provenance(h, typeOf)} ${snippet(h.body)}${rel(h.id)}`;
    });
    return `${head}\n${lines.join("\n")}${warn}`;
  }
  const head = `検索「${result.terms.join(" ")}」(${how}): ${result.total}件`;
  if (result.hits.length === 0) {
    return `${head}。別の語や、より短い語・長い語でも検索し直してから結論すること。`;
  }
  const lines = result.hits.map((h, i) => {
    const id = h.id ? ` [c:${h.id}]` : "";
    return `${i + 1}. ${location(h)}${id} ${provenance(h, typeOf)} ${snippet(h.body)}${rel(h.id)}`;
  });
  const more = result.total > result.hits.length ? `\n（ほか ${result.total - result.hits.length}件）` : "";
  return `${head}\n${lines.join("\n")}${more}${warn}`;
}

/** get の対象指定を解釈する。`c:<ID>`／`<ID>`、または `path` / `path:開始-終了`。 */
export function parseGetTarget(
  target: string,
): { kind: "id"; id: string } | { kind: "path"; path: string; from?: number; to?: number } {
  const t = target.trim();
  const idMatch = /^c:([0-9a-f]+)$/.exec(t);
  if (idMatch) return { kind: "id", id: idMatch[1] };
  if (ID_RE.test(t) && !t.includes(".")) return { kind: "id", id: t };
  const m = /^(.+?\.md)(?::(\d+)(?:-(\d+))?)?$/.exec(t);
  if (!m) throw new Error(`get の対象は c:<ID> か <パス>.md[:開始-終了] で指定してください: ${target}`);
  const from = m[2] ? Number(m[2]) : undefined;
  const to = m[3] ? Number(m[3]) : from;
  return { kind: "path", path: m[1], from, to };
}

function readLines(index: MemoryIndex, path: string): string[] {
  const abs = safeStorePath(index.dir, path);
  if (!existsSync(abs)) throw new Error(`ファイルがありません: ${path}`);
  return readFileSync(abs, "utf8").split("\n");
}

/** 行番号つきで表示する。メタ情報コメントは短い `[c:<ID>]` に置き換え、他のコメントは除く。 */
function numbered(lines: string[], from: number): string {
  return lines
    .map((l, i) => {
      const shown = stripComments(l.replace(/<!--\s*c:([0-9a-f]+)[^>]*-->/, "[c:$1]"));
      return `${from + i}\t${shown}`;
    })
    .join("\n");
}

/** get：安定 ID、またはパスと行範囲で本文を取り出す。ID 指定で related があれば関連を添える。 */
export function get(index: MemoryIndex, target: string, related?: RelatedFn): string {
  const t = parseGetTarget(target);
  if (t.kind === "id") {
    if (index.isForgotten(t.id)) return `c:${t.id} は忘却済みです（forget で論理削除されています）。`;
    const e = index.findById(t.id);
    if (!e) throw new Error(`ID c:${t.id} のエントリは見つかりません`);
    const by = index.invalidated().get(t.id);
    const note = by ? `（無効化済み: c:${by} に置き換えられた。現在の事実として扱わないこと）` : "";
    const lines = readLines(index, e.path).slice(e.start - 1, e.end);
    const rel = related ? related(t.id) : "";
    return `${location(e)} [c:${t.id}]${note}\n${numbered(lines, e.start)}${rel ? `\n${rel}` : ""}`;
  }
  const all = readLines(index, t.path);
  const from = Math.max(1, t.from ?? 1);
  const to = Math.min(all.length, t.to ?? all.length, from + MAX_GET_LINES - 1);
  if (from > all.length) throw new Error(`${t.path} は ${all.length} 行しかありません`);
  const cut = to < (t.to ?? all.length) ? `\n（${MAX_GET_LINES}行で打ち切り。続きは行範囲を指定）` : "";
  return `${t.path}:${from}-${to}\n${numbered(all.slice(from - 1, to), from)}${cut}`;
}
