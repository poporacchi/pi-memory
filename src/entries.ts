/**
 * Markdown 正本をエントリに分け、行末の HTML コメント（安定 ID・importance）を読み書きする（設計書 §4）。
 *
 * エントリの単位：
 * - MEMORY.md・日次ノート・people/INDEX.md：箇条書き1項目（字下げされた続きの行を含む）。
 *   箇条書きでない段落は、段落1つを1エントリとする（追記1回分＝1エントリの扱い）。
 * - people/<slug>.md：見出し1ブロック（見出しから次の見出しの直前まで）。
 * - フラッシュの原文追記（§7.1）：`<!-- flush c:<ID> -->` から `<!-- /flush -->` までを1エントリとする
 *   （追記1回分＝1エントリ。中に空行・見出し・箇条書きがあっても分割しない）。
 *
 * メタ情報はエントリ先頭行の行末に `<!-- c:<ID> imp:<1-10> -->` の形で置く。
 */
import { randomBytes } from "node:crypto";

export interface Entry {
  /** ストア内の相対パス */
  path: string;
  /** 1始まりの開始行・終了行（両端を含む） */
  start: number;
  end: number;
  id?: string;
  importance?: number;
  /** HTML コメントと箇条書き記号を除いた本文（検索・注入に使う） */
  body: string;
  /** 墓標行（`- [forget] c:<ID>`）なら、忘却対象の ID */
  forgets?: string;
  /** フラッシュの原文追記なら true */
  flush?: boolean;
}

const META_RE = /\s*<!--\s*c:([0-9a-f]{4,32})(?:\s+imp:(\d{1,2}))?\s*-->/;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
const HEADING_RE = /^#{1,6}\s/;
const BULLET_RE = /^(?:[-*+]|\d+[.)])\s+/;
const TOMBSTONE_RE = /^\[forget\]\s+c:([0-9a-f]{4,32})\b/;
const FLUSH_START_RE = /^<!--\s*flush(?:\s+c:([0-9a-f]{4,32}))?[^>]*-->/;
const FLUSH_END_RE = /^<!--\s*\/flush\s*-->\s*$/;

/** フラッシュの囲みの開始行・終了行。 */
export function flushMarkers(id: string): { start: string; end: string } {
  return { start: `<!-- flush c:${id} -->`, end: "<!-- /flush -->" };
}

/** ID の形式（8桁の16進数）。 */
export const ID_RE = /^[0-9a-f]{4,32}$/;

/** 見出しブロック単位で分けるファイルか。 */
export function isHeadingBlockFile(path: string): boolean {
  return path.startsWith("people/") && path !== "people/INDEX.md";
}

/** 日次ノートなら日付（YYYY-MM-DD）を返す。 */
export function dailyDate(path: string): string | undefined {
  return /^memory\/(\d{4}-\d{2}-\d{2})\.md$/.exec(path)?.[1];
}

/** HTML コメントを取り除く（ID 文字列を検索対象に入れないため）。 */
export function stripComments(text: string): string {
  return text.replace(COMMENT_RE, "").replace(/[ \t]+$/gm, "");
}

/** Markdown を行範囲のリストに分ける。 */
function splitRanges(lines: string[], headingBlocks: boolean): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const blank = (s: string) => s.trim() === "";
  if (headingBlocks) {
    let start = -1;
    for (let i = 0; i < lines.length; i++) {
      if (HEADING_RE.test(lines[i])) {
        if (start >= 0) ranges.push([start, i - 1]);
        start = i;
      } else if (start < 0 && !blank(lines[i])) {
        start = i;
      }
    }
    if (start >= 0) ranges.push([start, lines.length - 1]);
    return ranges
      .map(([s, e]) => {
        while (e > s && blank(lines[e])) e--;
        return [s, e] as [number, number];
      })
      .filter(([s, e]) => !(s === e && blank(lines[s])));
  }
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (FLUSH_START_RE.test(line)) {
      // 終了行が無い（途中で止まった）場合はファイル末尾までを1エントリとする
      let j = i + 1;
      while (j < lines.length && !FLUSH_END_RE.test(lines[j])) j++;
      ranges.push([i, Math.min(j, lines.length - 1)]);
      i = j + 1;
      continue;
    }
    if (blank(line) || HEADING_RE.test(line)) {
      i++;
      continue;
    }
    let j = i + 1;
    if (BULLET_RE.test(line)) {
      while (j < lines.length && !blank(lines[j]) && /^\s+\S/.test(lines[j])) j++;
    } else {
      while (
        j < lines.length &&
        !blank(lines[j]) &&
        !HEADING_RE.test(lines[j]) &&
        !BULLET_RE.test(lines[j])
      ) j++;
    }
    ranges.push([i, j - 1]);
    i = j;
  }
  return ranges;
}

/** Markdown テキストをエントリに分ける。 */
export function parseEntries(path: string, text: string): Entry[] {
  const lines = text.split("\n");
  return splitRanges(lines, isHeadingBlockFile(path)).map(([s, e]) => {
    const flush = FLUSH_START_RE.exec(lines[s]);
    const meta = META_RE.exec(lines[s]);
    const raw = lines.slice(s, e + 1).join("\n");
    const body = flush ? stripComments(raw).trim() : stripComments(raw).replace(BULLET_RE, "").trim();
    const entry: Entry = { path, start: s + 1, end: e + 1, body };
    if (flush?.[1]) entry.id = flush[1];
    else if (meta) entry.id = meta[1];
    if (meta?.[2] !== undefined) entry.importance = Number(meta[2]);
    if (flush) {
      entry.flush = true;
      return entry;
    }
    const t = TOMBSTONE_RE.exec(body);
    if (t) entry.forgets = t[1];
    return entry;
  });
}

/** 使われていない新しい ID を作る（8桁のランダム16進数。isUsed で衝突を避ける）。 */
export function newId(isUsed: (id: string) => boolean): string {
  for (let i = 0; i < 100; i++) {
    const id = randomBytes(4).toString("hex");
    if (!isUsed(id)) return id;
  }
  throw new Error("未使用の ID を生成できませんでした");
}

/** 行末に付けるメタ情報コメント。 */
export function metaComment(id: string, importance?: number): string {
  return importance === undefined ? `<!-- c:${id} -->` : `<!-- c:${id} imp:${importance} -->`;
}

export interface AssignResult {
  text: string;
  /** 新しく ID を付けた（または付け替えた）エントリの数 */
  assigned: number;
}

/**
 * ID のないエントリ、または ID を持ち続けてはいけないエントリに新しい ID を付ける。
 * - conflicts(id, entry)：既存の ID を付け替えるべきか（他ファイルで使用中、別内容での流用など）
 * - isTaken(id)：新しく発行する ID として使えないか（過去に一度でも発行された ID を含む）
 *   isTaken を省くと conflicts と同じ判定を使う。
 * 本文には手を入れず、エントリ先頭行の行末にコメントを足す（付け替え時はコメント内の ID だけ替える）。
 */
export function assignIds(
  path: string,
  text: string,
  conflicts: (id: string, entry?: Entry) => boolean,
  isTaken: (id: string) => boolean = (id) => conflicts(id),
): AssignResult {
  const lines = text.split("\n");
  const seen = new Set<string>();
  const isUsed = (id: string) => seen.has(id) || isTaken(id) || conflicts(id);
  let assigned = 0;
  for (const entry of parseEntries(path, text)) {
    const idx = entry.start - 1;
    if (entry.id && !seen.has(entry.id) && !conflicts(entry.id, entry)) {
      seen.add(entry.id);
      continue;
    }
    const id = newId(isUsed);
    seen.add(id);
    assigned++;
    if (entry.id) {
      // 通常のメタ情報コメントでも、フラッシュの開始行でも、行内の最初の c:<旧ID> だけを替える
      lines[idx] = lines[idx].replace(`c:${entry.id}`, `c:${id}`);
    } else {
      lines[idx] = `${lines[idx].replace(/[ \t]+$/, "")} ${metaComment(id)}`;
    }
  }
  return { text: lines.join("\n"), assigned };
}
