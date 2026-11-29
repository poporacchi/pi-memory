/**
 * 削除済みの記憶を夜間蒸留が復活させないための照合（§24 追補13 の採用1）。
 *
 * forget 済みの原文は日次ノートに残り、フラッシュの囲みなど別のエントリにも同じ内容が残りうる。
 * 蒸留がそこから同じ事実を拾い直して REVIEW.md に出すと、利用者が消したものが精選に戻ってしまう。
 * そこで、候補を台帳の forget・purge と照合し、一致したものは出さない。
 *
 * 「一致」の判定（まずは誤除外の少ない側から始める。実運用で見逃しが目立てば広げる）：
 * - source：候補の根拠 ID が forget・purge 済み
 * - target：置換の対象が forget・purge 済み（消した項目を新しい文で置き直すのも復活とみなす）
 * - exact：候補の本文が削除済みエントリの本文と完全に一致（先頭の時刻 HH:MM は除いて比べる）
 * - normalized：NFKC・小文字化のうえ、空白・句読点・記号と先頭の時刻を除いて一致
 * 埋め込みの類似度による判定は、別の事実を誤って除外するおそれがあるので入れていない。
 *
 * 台帳は平文を持たないため、比べるのはハッシュどうし。forget 済みの本文は索引から読めるが、
 * purge 済みの本文はもう無いので、purge のときに正規化後のハッシュ（norms）を台帳へ残しておく。
 */
import type { MemoryIndex } from "./index-db.ts";
import { bodyHash, type DistillExclusion } from "./ledger.ts";

const LEADING_TIME_RE = /^\d{1,2}:\d{2}\s+/;

/** 先頭の時刻（日次ノートの `HH:MM `）を除いた本文。 */
function withoutTime(text: string): string {
  return text.trim().replace(LEADING_TIME_RE, "");
}

/** 照合用の正規化：NFKC、小文字化、先頭の時刻・空白・句読点・記号を除く。 */
export function normalizeForMatch(text: string): string {
  return withoutTime(text.normalize("NFKC"))
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

/** 正規化後の本文のハッシュ（台帳に残す形）。 */
export function normHash(text: string): string {
  return bodyHash(normalizeForMatch(text));
}

/** 削除済みエントリの指紋（ID・本文ハッシュ・正規化後ハッシュ）。 */
export interface DeletedFingerprints {
  ids: Set<string>;
  /** 本文の完全一致（時刻を除いたもの）→ ID */
  exact: Map<string, string | undefined>;
  /** 正規化後の一致 → ID */
  normalized: Map<string, string | undefined>;
}

/**
 * 台帳の forget・purge と、索引に残る forget 済みの本文から指紋を作る。
 * 呼ぶたびに台帳を読み直す（書き込み直前の2回目の照合で、生成中の forget を拾うため）。
 */
export function deletedFingerprints(index: MemoryIndex): DeletedFingerprints {
  const ids = new Set<string>(index.forgottenIds());
  const exact = new Map<string, string | undefined>();
  const normalized = new Map<string, string | undefined>();
  for (const s of index.ledger.state().values()) {
    if (!s.forgotten_at && !s.purged) continue;
    ids.add(s.id);
    // 台帳の本文ハッシュは時刻つきの本文から作ったもの。候補が同じ形で出てきたときだけ当たる
    if (s.hash) exact.set(s.hash, s.id);
  }
  for (const e of index.ledger.events()) {
    if (e.ev === "forget" && e.norm) normalized.set(e.norm, e.id);
    if (e.ev === "purge" && e.method !== "replace") for (const n of e.norms ?? []) normalized.set(n, undefined);
  }
  if (ids.size > 0) {
    const rows = index.db
      .prepare("SELECT id, body FROM entries WHERE forgets IS NULL AND id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify([...ids])) as Array<{ id: string; body: string }>;
    for (const r of rows) {
      exact.set(bodyHash(r.body.trim()), r.id);
      exact.set(bodyHash(withoutTime(r.body)), r.id);
      normalized.set(normHash(r.body), r.id);
    }
  }
  return { ids, exact, normalized };
}

/** 照合する候補の形（蒸留の案）。 */
export interface CandidateLike {
  kind: "add" | "replace" | "delete";
  target?: string;
  sources: string[];
  body: string;
}

/**
 * 候補が削除済みのものと一致するか。一致すればその根拠を返す。
 * 削除（精選から外す）の案は何も復活させないので対象外。
 */
export function matchDeleted(
  fp: DeletedFingerprints,
  p: CandidateLike,
): Pick<DistillExclusion, "via" | "id"> | undefined {
  if (p.kind === "delete") return undefined;
  const src = p.sources.find((s) => fp.ids.has(s));
  if (src) return { via: "source", id: src };
  if (p.target && fp.ids.has(p.target)) return { via: "target", id: p.target };
  const ex = bodyHash(withoutTime(p.body));
  if (fp.exact.has(ex)) return { via: "exact", ...idPart(fp.exact.get(ex)) };
  const raw = bodyHash(p.body.trim());
  if (fp.exact.has(raw)) return { via: "exact", ...idPart(fp.exact.get(raw)) };
  const n = normHash(p.body);
  if (normalizeForMatch(p.body) && fp.normalized.has(n)) return { via: "normalized", ...idPart(fp.normalized.get(n)) };
  return undefined;
}

function idPart(id: string | undefined): { id?: string } {
  return id ? { id } : {};
}
