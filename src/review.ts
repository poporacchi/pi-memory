/**
 * REVIEW.md（夜間蒸留の反映案）と承認ゲート（設計書 §7.2・§9、§21 追補10 の決定）。
 *
 * - 蒸留は REVIEW.md の「未処理」節に案を足すだけで、MEMORY.md には触れない。
 * - 人間が `[ ]` を `[x]`（承認）または `[-]`（却下）にし、/memory review で反映する。
 * - 反映は「承認時点の REVIEW.md の記載どおり」に行う。案の本文が作成時から書き換えられていれば、
 *   そのことを台帳の review イベントに残す（edited と、作成時・反映時の本文ハッシュ）。
 * - 種別：追加（MEMORY.md の末尾へ）、置換（同じ位置で差し替え、新しい ID。supersedes / invalidate）、
 *   削除（MEMORY.md から外す。forget ではなく retire：根拠の日次ノートは検索に残る）。
 * - 処理した案（承認・却下）は「処理済み」節へ移す。
 *
 * 書式（1案）：
 *   - [ ] r:<8桁> 追加 (YYYY-MM-DD) 根拠: c:aaaa c:bbbb <!-- h:<本文ハッシュ> -->
 *     本文（2文字字下げ。複数行可）
 *   置換・削除では種別の後に対象 `c:<ID>` が入る。
 *   追補13 以後は、ハッシュのコメントに分類（cat:）と根拠から引き継いだ出典種別（st:）を添える：
 *   `<!-- h:<ハッシュ> cat:preference st:user_stated -->`。種別は承認時に根拠から求め直す（コメントは表示用）。
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { metaComment, newId, parseEntries } from "./entries.ts";
import type { MemoryIndex } from "./index-db.ts";
import { bodyHash, inheritSourceType, type LedgerEvent, type SourceType } from "./ledger.ts";
import { neutralizeComments } from "./ops.ts";
import { atomicReplace, localStamp, sha256, withLock } from "./store.ts";

export const REVIEW_FILENAME = "REVIEW.md";

export type ProposalKind = "add" | "replace" | "delete";
export type ProposalStatus = "pending" | "approved" | "rejected";
/** MEMORY.md の項目の分類（preference・policy が「好み・方針」系）。 */
export type ProposalCategory = "preference" | "policy" | "fact";
export const PROPOSAL_CATEGORIES: readonly ProposalCategory[] = ["preference", "policy", "fact"];

const KIND_LABEL: Record<ProposalKind, string> = { add: "追加", replace: "置換", delete: "削除" };
const LABEL_KIND: Record<string, ProposalKind> = { 追加: "add", 置換: "replace", 削除: "delete" };

export interface Proposal {
  rid: string;
  kind: ProposalKind;
  status: ProposalStatus;
  /** 置換・削除の対象 ID */
  target?: string;
  date: string;
  sources: string[];
  /** 本文（置換・追加では MEMORY.md に入る文、削除では理由） */
  body: string;
  /** 作成時の本文ハッシュ */
  originalHash?: string;
  /** 分類（追補13 以後の案） */
  category?: ProposalCategory;
  /** 根拠から引き継いだ出典種別（作成時点の表示用） */
  sourceType?: SourceType;
  /** REVIEW.md 内の行範囲（0始まり、両端を含む） */
  start: number;
  end: number;
}

const HEADER_RE =
  /^- \[( |x|X|-)\] r:([0-9a-f]{8}) (追加|置換|削除)(?: c:([0-9a-f]{4,32}))? \((\d{4}-\d{2}-\d{2})\)(?: 根拠: ([^<]*?))?\s*(?:<!-- h:([0-9a-f]+)((?:\s+[a-z]+:[a-z_]+)*)\s*-->)?\s*$/;

/** ハッシュのコメントに添えた `key:value` を読む。 */
function readTags(s: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of (s ?? "").matchAll(/([a-z]+):([a-z_]+)/g)) out[m[1]] = m[2];
  return out;
}

const TEMPLATE = `# REVIEW（夜間蒸留の反映案）

承認する案は \`[ ]\` を \`[x]\` に、却下する案は \`[-]\` にして、pi で \`/memory review\` を実行する。
本文は承認前に書き換えてよい（承認時点の記載どおりに反映し、書き換えたことは台帳に残る）。

## 未処理

## 処理済み
`;

function reviewPath(dir: string): string {
  return join(dir, REVIEW_FILENAME);
}

/** REVIEW.md の案を読む（未処理・処理済みの両方。処理済み節の案は status が pending でも返さない）。 */
export function parseReview(text: string): Proposal[] {
  const lines = text.split("\n");
  const out: Proposal[] = [];
  let inPending = true;
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s*処理済み/.test(lines[i])) inPending = false;
    else if (/^##\s*未処理/.test(lines[i])) inPending = true;
    const m = HEADER_RE.exec(lines[i]);
    if (!m) continue;
    let j = i + 1;
    while (j < lines.length && /^\s{2,}\S/.test(lines[j])) j++;
    const status: ProposalStatus = m[1] === " " ? "pending" : m[1] === "-" ? "rejected" : "approved";
    if (!inPending) {
      i = j - 1;
      continue;
    }
    const tags = readTags(m[8]);
    out.push({
      ...((PROPOSAL_CATEGORIES as readonly string[]).includes(tags.cat) ? { category: tags.cat as ProposalCategory } : {}),
      ...(tags.st ? { sourceType: tags.st as SourceType } : {}),
      rid: m[2],
      kind: LABEL_KIND[m[3]],
      status,
      target: m[4],
      date: m[5],
      sources: (m[6] ?? "").split(/[\s,、]+/).map((s) => s.replace(/^c:/, "")).filter(Boolean),
      body: lines.slice(i + 1, j).map((l) => l.replace(/^\s{2}/, "")).join("\n").trim(),
      originalHash: m[7],
      start: i,
      end: j - 1,
    });
    i = j - 1;
  }
  return out;
}

/** 1案を REVIEW.md の書式にする。 */
export function formatProposal(p: Omit<Proposal, "start" | "end" | "originalHash">): string {
  const target = p.target ? ` c:${p.target}` : "";
  const src = p.sources.length ? ` 根拠: ${p.sources.map((s) => `c:${s}`).join(" ")}` : "";
  const body = neutralizeComments(p.body)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => `  ${l}`);
  const mark = p.status === "approved" ? "x" : p.status === "rejected" ? "-" : " ";
  const tags = `${p.category ? ` cat:${p.category}` : ""}${p.sourceType ? ` st:${p.sourceType}` : ""}`;
  const head = `- [${mark}] r:${p.rid} ${KIND_LABEL[p.kind]}${target} (${p.date})${src} <!-- h:${bodyHash(body.map((l) => l.trim()).join("\n"))}${tags} -->`;
  return [head, ...body].join("\n");
}

/** 未処理の案の件数と最古の日付（滞留の検知用）。 */
export function pendingStats(dir: string): { count: number; oldest?: string } {
  if (!existsSync(reviewPath(dir))) return { count: 0 };
  const pending = parseReview(readFileSync(reviewPath(dir), "utf8")).filter((p) => p.status === "pending");
  const oldest = pending.map((p) => p.date).sort()[0];
  return { count: pending.length, oldest };
}

/**
 * 滞留の警告文（§6・§14）。未処理が maxPending 件を超えるか、最古の案が maxAgeDays 日を超えたら返す。
 */
export function stalenessWarning(
  dir: string,
  limits: { maxPending: number; maxAgeDays: number },
  now = new Date(),
): string | undefined {
  const { count, oldest } = pendingStats(dir);
  if (count === 0) return undefined;
  const ageDays = oldest ? Math.floor((now.getTime() - new Date(`${oldest}T00:00:00`).getTime()) / 86_400_000) : 0;
  if (count <= limits.maxPending && ageDays <= limits.maxAgeDays) return undefined;
  return `REVIEW.md に未処理の反映案が ${count}件たまっています（最古 ${oldest}、${ageDays}日経過）。/memory review で承認か却下を。`;
}

export interface NewProposal {
  kind: ProposalKind;
  target?: string;
  sources: string[];
  body: string;
  category?: ProposalCategory;
  sourceType?: SourceType;
}

/**
 * 蒸留の案を REVIEW.md の「未処理」節の末尾へ足す（ロック取得済みであること）。
 * REVIEW.md が無ければひな形から作る。戻り値は付けた案の ID。
 */
export function appendProposals(dir: string, proposals: NewProposal[], date: string, isUsed: (rid: string) => boolean): string[] {
  const path = reviewPath(dir);
  const text = existsSync(path) ? readFileSync(path, "utf8") : TEMPLATE;
  const lines = text.split("\n");
  let at = lines.findIndex((l) => /^##\s*処理済み/.test(l));
  if (at < 0) {
    lines.push("", "## 処理済み");
    at = lines.length - 2;
  }
  while (at > 0 && lines[at - 1].trim() === "") at--;
  const taken = new Set(parseReview(text).map((p) => p.rid));
  const rids: string[] = [];
  const blocks = proposals.map((p) => {
    const rid = newId((x) => taken.has(x) || isUsed(x));
    taken.add(rid);
    rids.push(rid);
    return formatProposal({ ...p, rid, status: "pending", date });
  });
  lines.splice(at, 0, ...(at > 0 && lines[at - 1].startsWith("## ") ? [""] : []), ...blocks, "");
  const next = lines.join("\n");
  if (existsSync(path)) atomicReplace(path, next, sha256(text));
  else writeFileSync(path, next, { flag: "wx" });
  return rids;
}

export interface ReviewOutcome {
  applied: Array<{ rid: string; kind: ProposalKind; id?: string; edited: boolean }>;
  rejected: string[];
  failed: Array<{ rid: string; reason: string }>;
}

/** MEMORY.md の箇条書き1項目を作る。 */
function bullet(body: string, id: string): string[] {
  const [first, ...rest] = neutralizeComments(body).split("\n").map((l) => l.trim()).filter(Boolean);
  return [`- ${first} ${metaComment(id)}`, ...rest.map((l) => `  ${l}`)];
}

/**
 * 承認・却下済みの案を処理する。承認された案だけを MEMORY.md へ反映し、処理した案を「処理済み」節へ移す。
 * MEMORY.md と REVIEW.md の書き換えはロックの下で、ハッシュを確かめてから行う。
 */
export function applyReview(index: MemoryIndex, now = new Date()): ReviewOutcome {
  index.sync();
  const outcome: ReviewOutcome = { applied: [], rejected: [], failed: [] };
  withLock(index.dir, () => {
    const rpath = reviewPath(index.dir);
    if (!existsSync(rpath)) return;
    const rtext = readFileSync(rpath, "utf8");
    const decided = parseReview(rtext).filter((p) => p.status !== "pending");
    if (decided.length === 0) return;

    const mpath = join(index.dir, "MEMORY.md");
    const mtext = existsSync(mpath) ? readFileSync(mpath, "utf8") : "# 長期記憶\n";
    let mlines = mtext.split("\n");
    const ts = now.toISOString();
    const { date } = localStamp(now);
    const events: LedgerEvent[] = [];
    const done = new Map<string, string>(); // rid → 処理済み節での表示の末尾
    const claims = index.ledger.state();
    /** 派生記憶の出典種別：根拠のうち最も弱いものを引き継ぐ（§24 追補13 の採用2） */
    const derived = (sources: string[]) => {
      const st = inheritSourceType(sources.map((s) => claims.get(s)?.source_type));
      return { ...(sources.length ? { sources } : {}), ...(st ? { source_type: st } : {}) };
    };

    for (const p of decided) {
      if (p.status === "rejected") {
        events.push({ ev: "review", ts, review: p.rid, decision: "rejected", kind: p.kind });
        outcome.rejected.push(p.rid);
        done.set(p.rid, `却下 ${date}`);
        continue;
      }
      const appliedHash = bodyHash(p.body);
      const edited = !!p.originalHash && p.originalHash !== appliedHash;
      const base = { ev: "review" as const, ts, review: p.rid, decision: "approved" as const, kind: p.kind, edited, ...(p.originalHash ? { proposal_hash: p.originalHash } : {}), applied_hash: appliedHash };
      const entries = parseEntries("MEMORY.md", mlines.join("\n"));
      const target = p.target ? entries.find((e) => e.id === p.target) : undefined;
      if (p.kind !== "add" && !target) {
        outcome.failed.push({ rid: p.rid, reason: `対象 c:${p.target} が MEMORY.md にありません` });
        continue;
      }
      if (p.kind !== "delete" && !p.body) {
        outcome.failed.push({ rid: p.rid, reason: "本文が空です" });
        continue;
      }
      if (p.kind === "delete") {
        mlines.splice(target!.start - 1, target!.end - target!.start + 1);
        events.push({ ev: "retire", ts, id: target!.id!, review: p.rid }, { ...base, target: target!.id });
        outcome.applied.push({ rid: p.rid, kind: p.kind, edited });
        done.set(p.rid, `反映 ${date}`);
        continue;
      }
      const id = newId((x) => index.idInUse(x) || events.some((e) => e.ev === "create" && e.id === x));
      const block = bullet(p.body, id);
      const hash = bodyHash(parseEntries("MEMORY.md", block.join("\n"))[0].body);
      if (p.kind === "add") {
        while (mlines.length && mlines[mlines.length - 1] === "") mlines.pop();
        mlines = [...mlines, ...block, ""];
        events.push({ ev: "create", ts, id, source: "review", path: "MEMORY.md", hash, valid_from: ts, ...derived(p.sources) });
      } else {
        mlines.splice(target!.start - 1, target!.end - target!.start + 1, ...block);
        events.push(
          { ev: "create", ts, id, source: "review", path: "MEMORY.md", hash, valid_from: ts, supersedes: target!.id, ...derived(p.sources) },
          { ev: "invalidate", ts, id: target!.id!, invalidated_at: ts, by: id },
          { ev: "retire", ts, id: target!.id!, review: p.rid },
        );
      }
      events.push({ ...base, ...(target ? { target: target.id } : {}), result: id });
      outcome.applied.push({ rid: p.rid, kind: p.kind, id, edited });
      done.set(p.rid, `反映 ${date} → c:${id}`);
    }

    // REVIEW.md：処理した案を未処理節から外し、処理済み節へ移す
    const rlines = rtext.split("\n");
    const moved: string[] = [];
    for (const p of [...decided].sort((a, b) => b.start - a.start)) {
      const tail = done.get(p.rid);
      if (!tail) continue; // 反映に失敗した案は未処理のまま残す
      const block = rlines.splice(p.start, p.end - p.start + 1);
      block[0] = block[0].replace(/ <!-- h:[0-9a-f]+[^>]*-->$/, "") + `（${tail}）`;
      moved.unshift(...block);
    }
    let at = rlines.findIndex((l) => /^##\s*処理済み/.test(l));
    if (at < 0) {
      rlines.push("", "## 処理済み");
      at = rlines.length - 1;
    }
    rlines.splice(at + 1, 0, "", ...moved);

    if (outcome.applied.length > 0) {
      const next = mlines.join("\n");
      if (existsSync(mpath)) atomicReplace(mpath, next, sha256(mtext));
      else writeFileSync(mpath, next, { flag: "wx" });
    }
    atomicReplace(rpath, rlines.join("\n").replace(/\n{3,}/g, "\n\n"), sha256(rtext));
    index.ledger.append(events);
  });
  index.sync();
  return outcome;
}
