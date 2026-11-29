/**
 * memory ツールの note / forget（設計書 §5・§9、追補6・8）。
 *
 * - note：秘密情報フィルタを通してから、今日の日次ノートへ箇条書き1項目として追記し、台帳に create を記録する。
 *   path=c:<ID> を付けると「その ID を置き換える記録」になり、台帳に supersedes と invalidate を記録する。
 *   importance は記録のみ。
 * - forget：台帳に forget イベントを記録する（Phase 2 以後。Markdown は書き換えない）。
 *   Phase 1 の墓標行は記録として有効なまま残り、検索からの除外は墓標行と台帳の両方で判定する。
 *
 * Markdown への追記と台帳への記録は、同じロックの中で行う。
 */
import { metaComment, newId, parseEntries } from "./entries.ts";
import type { MemoryIndex } from "./index-db.ts";
import { normHash } from "./deleted.ts";
import { bodyHash, type LedgerEvent, SOURCE_TYPES, type SourceType } from "./ledger.ts";
import { detectSecrets } from "./secrets.ts";
import { appendToDaily, dailyNotePath, ensureStore, localStamp, withLock } from "./store.ts";

/** モデルが書いた本文で HTML コメントを偽造できないよう、コメント記号を崩す。 */
export function neutralizeComments(text: string): string {
  return text.replace(/<!--/g, "<!- -").replace(/-->/g, "- ->");
}

/** 複数行の本文を、箇条書き1項目（続きの行は字下げ）に整える。空行は詰める。 */
function toBulletBody(text: string): string[] {
  return neutralizeComments(text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/** 秘密情報を含んでいれば書き込みを拒否する。値は出さず種類名だけを伝える。 */
function rejectSecrets(text: string): void {
  const kinds = detectSecrets(text);
  if (kinds.length > 0) {
    throw new Error(
      `秘密情報らしい内容（${kinds.join("、")}）を検出したため記録しませんでした。値を伏せて書き直してください。`,
    );
  }
}

function validateImportance(importance: number | undefined): void {
  if (importance === undefined) return;
  if (!Number.isInteger(importance) || importance < 1 || importance > 10) {
    throw new Error(`importance は 1〜10 の整数で指定してください: ${importance}`);
  }
}

/**
 * note の出典種別を決める（§24 追補13 の採用2）。
 * 省略時は inferred（モデルの推論）として記録する。好み・方針へ昇格させてよいのは、
 * 本人の明言（user_stated）か観察（observed）だと明示されたものだけにするため（安全側の既定）。
 */
export function resolveSourceType(value: string | undefined): SourceType {
  if (value === undefined || value === "") return "inferred";
  if (!(SOURCE_TYPES as readonly string[]).includes(value)) {
    throw new Error(`source_type は ${SOURCE_TYPES.join(" / ")} のいずれかで指定してください: ${value}`);
  }
  return value as SourceType;
}

/** `c:<ID>` または `<ID>` から ID を取り出す。 */
export function parseIdRef(ref: string): string {
  const id = ref.trim().replace(/^c:/, "");
  if (!/^[0-9a-f]{4,32}$/.test(id)) throw new Error(`ID は c:<16進数> で指定してください: ${ref}`);
  return id;
}

/** 置換・忘却の対象として有効な ID か検査する。 */
function assertLiveTarget(index: MemoryIndex, id: string): void {
  if (index.isForgotten(id)) throw new Error(`c:${id} は既に忘却済みです`);
  const by = index.invalidated().get(id);
  if (by) throw new Error(`c:${id} は既に c:${by} に置き換えられています`);
  if (!index.findById(id)) throw new Error(`ID c:${id} のエントリは見つかりません`);
}

export interface NoteResult {
  path: string;
  id: string;
  supersedes?: string;
}

/** 今日の日次ノートへ追記する。supersedes を渡すと、その ID を置き換える記録になる。 */
export function note(
  index: MemoryIndex,
  text: string,
  importance?: number,
  now = new Date(),
  supersedes?: string,
  sourceType?: string,
): NoteResult {
  const lines = toBulletBody(text ?? "");
  if (lines.length === 0) throw new Error("note には text が必要です");
  validateImportance(importance);
  const source_type = resolveSourceType(sourceType);
  rejectSecrets(text);

  ensureStore(index.dir);
  index.sync();
  const target = supersedes ? parseIdRef(supersedes) : undefined;
  if (target) assertLiveTarget(index, target);

  const { date, time } = localStamp(now);
  const ts = now.toISOString();
  const id = newId((x) => index.idInUse(x));
  const [first, ...rest] = lines;
  const block = [`- ${time} ${first} ${metaComment(id, importance)}`, ...rest.map((l) => `  ${l}`)].join("\n");
  const path = dailyNotePath(date);
  const events: LedgerEvent[] = [
    {
      ev: "create",
      ts,
      id,
      source: "note",
      path,
      hash: bodyHash(parseEntries(path, block)[0].body),
      valid_from: ts,
      ...(target ? { supersedes: target } : {}),
      ...(importance !== undefined ? { importance } : {}),
      source_type,
    },
  ];
  if (target) events.push({ ev: "invalidate", ts, id: target, invalidated_at: ts, by: id });

  withLock(index.dir, () => {
    appendToDaily(index.dir, date, block);
    index.ledger.append(events);
  });
  index.sync();
  return { path, id, ...(target ? { supersedes: target } : {}) };
}

/**
 * 指定 ID のエントリを論理削除する。
 * 今日の日次ノートに墓標行（理由つき）を追記し、同じロックの中で台帳に forget を記録する。
 * 理由の平文は Markdown 側にだけ置く（台帳は平文を持たない）。
 */
export function forget(index: MemoryIndex, target: string, reason = "", now = new Date()): NoteResult {
  const id = parseIdRef(target);
  rejectSecrets(reason);
  index.sync();
  if (index.isForgotten(id)) throw new Error(`c:${id} は既に忘却済みです`);
  const entry = index.findById(id);
  if (!entry) throw new Error(`ID c:${id} のエントリは見つかりません`);
  // 正規化後の本文ハッシュを残す（後で日次ノートが消されても、蒸留の復活防止に使えるように）
  const norm = normHash(entry.body);

  const { date, time } = localStamp(now);
  const ts = now.toISOString();
  const tombId = newId((x) => index.idInUse(x));
  const why = toBulletBody(reason).join(" ");
  const line = `- [forget] c:${id} (${time})${why ? ` ${why}` : ""} ${metaComment(tombId)}`;
  const path = dailyNotePath(date);
  withLock(index.dir, () => {
    appendToDaily(index.dir, date, line);
    index.ledger.append([
      { ev: "forget", ts, id, norm },
      { ev: "create", ts, id: tombId, source: "note", path, hash: bodyHash(parseEntries(path, line)[0].body), valid_from: ts, source_type: "user_stated" },
    ]);
  });
  index.sync();
  return { path, id: tombId };
}
