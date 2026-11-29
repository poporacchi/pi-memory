/**
 * 記憶の承認（REVIEW.md）の印付けをスマホから行うための読み書き。
 *
 * - 一覧：固定ストアの REVIEW.md を src/review.ts の parseReview で読み、「未処理」節の案を返す。
 *   根拠の出典種別は台帳（claims.jsonl）から、置換・削除の対象の現在の本文は MEMORY.md から読む（どちらも読むだけ）。
 * - 印付け：該当する案の見出し行の `[ ]`・`[x]`・`[-]` の1文字だけを変える。他の行には触れない。
 *   書き込みはストアのロックを取り、rename による原子的な置き換え（atomicReplace）で行う。
 * - 反映（MEMORY.md の変更）はここでは行わない。従来どおり pi の /memory review と確認ダイアログを通す。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEntries } from "../src/entries.ts";
import { Ledger } from "../src/ledger.ts";
import { parseReview, type ProposalStatus, REVIEW_FILENAME } from "../src/review.ts";
import { atomicReplace, sha256, withLock } from "../src/store.ts";

export const REVIEW_MARKS: readonly ProposalStatus[] = ["approved", "rejected", "pending"];
const MARK_CHAR: Record<ProposalStatus, string> = { approved: "x", rejected: "-", pending: " " };
const MARK_RE = /^- \[( |x|X|-)\]/;

/** 一覧で返す1案。 */
export interface ReviewItem {
  rid: string;
  kind: "add" | "replace" | "delete";
  mark: ProposalStatus;
  date: string;
  target?: string;
  /** 置換・削除の対象の、MEMORY.md にある現在の本文（見つからなければ無し） */
  targetBody?: string;
  body: string;
  sources: Array<{ id: string; sourceType?: string }>;
  category?: string;
  sourceType?: string;
}

/** 印付けの誤り（HTTP の状態コードつき）。 */
export class ReviewError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** REVIEW.md の未処理の案を一覧にする（ファイルが無ければ空）。 */
export function listReview(storeDir: string): ReviewItem[] {
  const path = join(storeDir, REVIEW_FILENAME);
  if (!existsSync(path)) return [];
  const proposals = parseReview(readFileSync(path, "utf8"));
  const state = new Ledger(storeDir).state();
  const memory = readMemoryBodies(storeDir);
  return proposals.map((p) => ({
    rid: p.rid,
    kind: p.kind,
    mark: p.status,
    date: p.date,
    ...(p.target ? { target: p.target } : {}),
    ...(p.target && memory.has(p.target) ? { targetBody: memory.get(p.target) } : {}),
    body: p.body,
    sources: p.sources.map((id) => {
      const t = state.get(id)?.source_type;
      return t ? { id, sourceType: t } : { id };
    }),
    ...(p.category ? { category: p.category } : {}),
    ...(p.sourceType ? { sourceType: p.sourceType } : {}),
  }));
}

/** MEMORY.md の ID → 本文。 */
function readMemoryBodies(storeDir: string): Map<string, string> {
  const path = join(storeDir, "MEMORY.md");
  const out = new Map<string, string>();
  if (!existsSync(path)) return out;
  for (const e of parseEntries("MEMORY.md", readFileSync(path, "utf8"))) if (e.id && !e.forgets) out.set(e.id, e.body);
  return out;
}

/**
 * REVIEW.md の本文のうち、rid の案の印だけを mark に変えた文字列を返す（変更が無ければ同じ文字列）。
 * 対象は「未処理」節の案だけ。見つからなければ 404、同じ rid が複数あれば 409 の ReviewError。
 */
export function setMarkInText(text: string, rid: string, mark: ProposalStatus): string {
  const hits = parseReview(text).filter((p) => p.rid === rid);
  if (hits.length === 0) throw new ReviewError(404, `未処理の案にありません: r:${rid}`);
  if (hits.length > 1) throw new ReviewError(409, `同じ ID の案が複数あります: r:${rid}（端末で REVIEW.md を直してください）`);
  const lines = text.split("\n");
  const at = hits[0].start;
  if (!MARK_RE.test(lines[at])) throw new ReviewError(409, `印の位置が読めません: r:${rid}`);
  lines[at] = lines[at].replace(MARK_RE, `- [${MARK_CHAR[mark]}]`);
  return lines.join("\n");
}

/** 印付けの入力を検査する。 */
export function parseMarkRequest(body: Record<string, unknown>): { rid: string; mark: ProposalStatus } {
  const rid = typeof body.rid === "string" ? body.rid.replace(/^r:/, "") : "";
  if (!/^[0-9a-f]{8}$/.test(rid)) throw new ReviewError(400, "rid は8桁の16進数で指定してください");
  if (!(REVIEW_MARKS as readonly unknown[]).includes(body.mark)) {
    throw new ReviewError(400, "mark は approved / rejected / pending のいずれかです");
  }
  return { rid, mark: body.mark as ProposalStatus };
}

/** REVIEW.md の rid の案に印を付ける（ロックを取り、原子的に書き換える）。変えた後の案を返す。 */
export function markReview(storeDir: string, rid: string, mark: ProposalStatus): ReviewItem {
  const path = join(storeDir, REVIEW_FILENAME);
  if (!existsSync(path)) throw new ReviewError(404, "REVIEW.md がありません");
  withLock(storeDir, () => {
    const text = readFileSync(path, "utf8");
    const next = setMarkInText(text, rid, mark);
    if (next !== text) atomicReplace(path, next, sha256(text));
  });
  const item = listReview(storeDir).find((p) => p.rid === rid);
  if (!item) throw new ReviewError(409, `印を付けた後に案が読めません: r:${rid}`);
  return item;
}
