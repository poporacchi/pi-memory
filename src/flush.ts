/**
 * compaction 前フラッシュ（設計書 §7.1、§19 追補8）と、終了時の未保存検査で使う処理。
 *
 * - 未保存のターン（ユーザーとアシスタントの発言本文のみ。ツール呼び出し・ツール結果は含めない）を
 *   原文のまま日次ノートへ追記する。追記1回分を1エントリ（フラッシュの囲み）とする。
 * - 自動経路なので、秘密情報は書き込みを止めずに伏字化し、伏字化した事実を本文の見出し行と台帳に残す。
 * - どこまで保存したかは、pi のセッションにカスタムエントリ（FLUSH_ENTRY_TYPE）として残し、二重保存を防ぐ。
 * - tool result clearing は、compaction で要約へ渡す分からだけツール結果を除く（§19 追補8 の決定）。
 *   セッションの記録そのものと、要約後も残るメッセージには手を入れない（プロンプトキャッシュを損なわない）。
 */
import { flushMarkers, newId, parseEntries } from "./entries.ts";
import type { MemoryIndex } from "./index-db.ts";
import { bodyHash } from "./ledger.ts";
import { neutralizeComments } from "./ops.ts";
import { redactSecrets } from "./secrets.ts";
import { appendToDaily, dailyNotePath, ensureStore, localStamp, withLock } from "./store.ts";

/** フラッシュ済みの範囲を記録する pi のカスタムエントリの種類名。 */
export const FLUSH_ENTRY_TYPE = "pi-memory-flush";

/** 保存の対象となる1発言。 */
export interface Turn {
  entryId: string;
  role: "user" | "assistant";
  text: string;
}

/** pi のセッションエントリのうち、ここで使う形（構造的に必要な部分だけ）。 */
interface SessionEntryLike {
  type: string;
  id: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; content?: unknown };
}

/** メッセージの本文テキストだけを取り出す（画像・思考・ツール呼び出しは含めない）。 */
export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type: "text"; text: string } => !!p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

/** セッションに記録済みの、フラッシュ済みエントリ ID。 */
export function flushedEntryIds(entries: readonly SessionEntryLike[]): Set<string> {
  const out = new Set<string>();
  for (const e of entries) {
    if (e.type !== "custom" || e.customType !== FLUSH_ENTRY_TYPE) continue;
    const ids = (e.data as { entryIds?: unknown } | undefined)?.entryIds;
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") out.add(id);
  }
  return out;
}

/**
 * まだ保存していない発言を集める。
 * uptoEntryId を渡すと、そのエントリの手前まで（compaction で要約される範囲）に限る。
 */
export function collectUnsavedTurns(entries: readonly SessionEntryLike[], uptoEntryId?: string | null): Turn[] {
  const flushed = flushedEntryIds(entries);
  const turns: Turn[] = [];
  for (const e of entries) {
    if (uptoEntryId && e.id === uptoEntryId) break;
    if (e.type !== "message" || flushed.has(e.id)) continue;
    const role = e.message?.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = messageText(e.message?.content).trim();
    if (text) turns.push({ entryId: e.id, role, text });
  }
  return turns;
}

/** フラッシュの囲みを組み立てる。秘密情報は伏字化し、伏字化した種類を返す。 */
export function buildFlushBlock(turns: Turn[], id: string, time: string): { block: string; redacted: string[] } {
  const kinds = new Set<string>();
  const body = turns.map((t) => {
    const r = redactSecrets(t.text);
    for (const k of r.kinds) kinds.add(k);
    return `[${t.role === "user" ? "User" : "Assistant"}] ${neutralizeComments(r.text)}`;
  });
  const redacted = [...kinds];
  const note = redacted.length ? `（伏字化: ${redacted.join("、")}）` : "";
  const { start, end } = flushMarkers(id);
  const header = `[flush ${time}] compaction 前の未保存ターン ${turns.length}件${note}`;
  return { block: [start, header, ...body, end].join("\n"), redacted };
}

export interface FlushResult {
  path: string;
  id: string;
  turns: number;
  redacted: string[];
}

/** 発言を日次ノートへ追記し、台帳に create（source=flush）を記録する。 */
export function flushTurns(index: MemoryIndex, turns: Turn[], now = new Date()): FlushResult | undefined {
  if (turns.length === 0) return undefined;
  ensureStore(index.dir);
  index.sync();
  const { date, time } = localStamp(now);
  const ts = now.toISOString();
  const id = newId((x) => index.idInUse(x));
  const { block, redacted } = buildFlushBlock(turns, id, time);
  const path = dailyNotePath(date);
  const hash = bodyHash(parseEntries(path, block)[0].body);
  withLock(index.dir, () => {
    appendToDaily(index.dir, date, block);
    index.ledger.append([
      { ev: "create", ts, id, source: "flush", path, hash, valid_from: ts, source_type: "observed", ...(redacted.length ? { redacted } : {}) },
    ]);
  });
  index.sync();
  return { path, id, turns: turns.length, redacted };
}

/** 要約へ渡すメッセージの形（ここで使う部分だけ）。 */
interface MessageLike {
  role?: string;
  toolName?: string;
  content?: unknown;
}

/**
 * compaction の要約へ渡すメッセージ配列から、ツール結果の本文を除く（配列をその場で書き換える）。
 * 元のメッセージオブジェクトは書き換えず、置き換えたコピーを入れる。戻り値は除いた件数。
 */
export function clearToolResults(preparation: {
  messagesToSummarize?: MessageLike[];
  turnPrefixMessages?: MessageLike[];
}): number {
  let cleared = 0;
  for (const list of [preparation.messagesToSummarize, preparation.turnPrefixMessages]) {
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m?.role !== "toolResult") continue;
      const size = messageText(m.content).length;
      list[i] = {
        ...m,
        content: [{ type: "text", text: `[ツール結果は除去済み: ${m.toolName ?? "tool"}, ${size}文字]` }],
      };
      cleared++;
    }
  }
  return cleared;
}

/**
 * 終了時の未保存検査（§19 追補8 の案A）：自動では追記せず、台帳に unsaved_exit を記録する。
 * 戻り値は未保存の発言数（0 なら何も記録しない）。
 */
export function recordUnsavedExit(
  index: MemoryIndex,
  entries: readonly SessionEntryLike[],
  sessionFile: string | undefined,
  now = new Date(),
): number {
  const turns = collectUnsavedTurns(entries).length;
  if (turns === 0) return 0;
  withLock(index.dir, () =>
    index.ledger.append([
      { ev: "unsaved_exit", ts: now.toISOString(), turns, ...(sessionFile ? { session: sessionFile } : {}) },
    ]),
  );
  return turns;
}

/**
 * 次回開始時の一行通知。まだ通知していない未保存終了があれば文面を返し、通知済みとして台帳に記録する。
 */
export function takeUnsavedNotice(index: MemoryIndex, now = new Date()): string | undefined {
  const pending = index.ledger.pendingUnsavedExit();
  if (!pending) return undefined;
  withLock(index.dir, () =>
    index.ledger.append([{ ev: "unsaved_notified", ts: now.toISOString(), ref: pending.ts }]),
  );
  const where = pending.session ? `会話は ${pending.session} に残っています` : "会話は pi のセッションファイルに残っています";
  return `pi-memory: 前回のセッション（${pending.ts}）は、記憶に保存していない発言 ${pending.turns}件を残して終了しました。${where}。`;
}

/** 本文パーツを伏字化したコピーを返す（変わらなければ undefined）。 */
function redactContent(content: unknown): { content: unknown; kinds: string[] } | undefined {
  if (typeof content === "string") {
    const r = redactSecrets(content);
    return r.kinds.length ? { content: r.text, kinds: r.kinds } : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const kinds = new Set<string>();
  const parts = content.map((p) => {
    if (!p || p.type !== "text" || typeof p.text !== "string") return p;
    const r = redactSecrets(p.text);
    for (const k of r.kinds) kinds.add(k);
    return r.kinds.length ? { ...p, text: r.text } : p;
  });
  return kinds.size ? { content: parts, kinds: [...kinds] } : undefined;
}

/**
 * compaction の要約へ渡す発言（ユーザー・アシスタント）と前回の要約文を伏字化する（§20 追補9、§21 で既定オン）。
 * 配列の要素を伏字化したコピーに差し替えるだけで、元のメッセージとセッションの記録は変えない。
 * 戻り値は伏字化したメッセージ数と種類。
 */
export function redactForSummary(preparation: {
  messagesToSummarize?: MessageLike[];
  turnPrefixMessages?: MessageLike[];
  previousSummary?: string;
}): { messages: number; kinds: string[] } {
  const kinds = new Set<string>();
  let messages = 0;
  for (const list of [preparation.messagesToSummarize, preparation.turnPrefixMessages]) {
    if (!Array.isArray(list)) continue;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (m?.role !== "user" && m?.role !== "assistant") continue;
      const r = redactContent(m.content);
      if (!r) continue;
      list[i] = { ...m, content: r.content };
      for (const k of r.kinds) kinds.add(k);
      messages++;
    }
  }
  if (typeof preparation.previousSummary === "string") {
    const r = redactSecrets(preparation.previousSummary);
    if (r.kinds.length) {
      preparation.previousSummary = r.text;
      for (const k of r.kinds) kinds.add(k);
    }
  }
  return { messages, kinds: [...kinds] };
}
