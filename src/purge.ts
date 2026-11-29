/**
 * purge（物理削除、非常用。設計書 §9、§19 追補8）。
 *
 * - 人間が /memory purge コマンドで明示的に起動する。memory ツール（モデル側）からは呼べない。
 * - 対象の指定は ID（c:<ID>、その1エントリ）か、文字列（それを含むエントリをすべて）。
 * - 文字列指定では、エントリごと消す方式（entry）と、その文字列だけを [purged] に置き換える方式（replace）を選べる
 *   （§20 追補9。フラッシュの囲みに当たったときに会話のかたまりごと消えるのを避けるため）。
 * - 実行前に対象の一覧を返し、利用者の確認を経てから消す。確認から実行までに正本が変わっていたら中止する。
 * - ストア内の全コピー（MEMORY.md、日次ノート、people/、REVIEW.md）から行を除き、索引はファイルごと作り直す。
 * - 台帳は書き換えず、purge イベント（ID と本文ハッシュだけ）を追記する。
 * - 範囲外：pi のセッションファイル、外部バックアップ、git の履歴（手順だけ示す）。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseEntries, stripComments } from "./entries.ts";
import type { LedgerEvent } from "./ledger.ts";
import type { MemoryIndex } from "./index-db.ts";
import { bodyHash } from "./ledger.ts";
import { normHash } from "./deleted.ts";
import { atomicReplace, listSourceFiles, safeStorePath, sha256, withLock } from "./store.ts";

export type PurgeSpec = { mode: "id"; id: string } | { mode: "text"; text: string };
export type PurgeMethod = "entry" | "replace";

/** 置換方式で使う置き換え文字列。 */
export const PURGED_MARK = "[purged]";

export interface PurgeTarget {
  path: string;
  /** 1始まりの行範囲（両端を含む） */
  start: number;
  end: number;
  id?: string;
  hash: string;
  /** 確認用の短い表示（文字列指定のときは、その文字列を伏せる） */
  preview: string;
}

const MIN_TEXT_LENGTH = 3;

/** コマンド引数を解釈する。`c:<ID>` または `text <文字列>`。 */
export function parsePurgeArgs(args: string): PurgeSpec {
  const a = args.trim();
  const id = /^c:([0-9a-f]{4,32})$/.exec(a);
  if (id) return { mode: "id", id: id[1] };
  const t = /^text\s+(.+)$/s.exec(a);
  if (t) {
    const text = t[1].trim().replace(/^["'「](.*)["'」]$/s, "$1");
    if ([...text].length < MIN_TEXT_LENGTH) throw new Error(`文字列は ${MIN_TEXT_LENGTH} 文字以上で指定してください`);
    return { mode: "text", text };
  }
  throw new Error("使い方: /memory purge c:<ID>  または  /memory purge text <文字列>");
}

/** purge の対象になるファイル（正本と REVIEW.md）。 */
function purgeFiles(dir: string): string[] {
  const files = listSourceFiles(dir);
  if (existsSync(join(dir, "REVIEW.md"))) files.push("REVIEW.md");
  return files;
}

function preview(body: string, spec: PurgeSpec): string {
  let shown = body.replace(/\s*\n\s*/g, " / ");
  if (spec.mode === "text") shown = shown.split(spec.text).join("＊＊＊");
  return [...shown].length > 60 ? `${[...shown].slice(0, 60).join("")}…` : shown;
}

/** 対象を探す（ファイルには触れない）。 */
export function findPurgeTargets(dir: string, spec: PurgeSpec): PurgeTarget[] {
  const targets: PurgeTarget[] = [];
  for (const path of purgeFiles(dir)) {
    const text = readFileSync(safeStorePath(dir, path), "utf8");
    const lines = text.split("\n");
    const covered = new Set<number>();
    for (const e of parseEntries(path, text)) {
      for (let i = e.start; i <= e.end; i++) covered.add(i);
      const raw = lines.slice(e.start - 1, e.end).join("\n");
      const hit = spec.mode === "id" ? e.id === spec.id : raw.includes(spec.text);
      if (hit) {
        targets.push({ path, start: e.start, end: e.end, id: e.id, hash: bodyHash(e.body), preview: preview(e.body, spec) });
      }
    }
    // 文字列指定では、エントリに属さない行（見出しなど）も対象にする
    if (spec.mode === "text") {
      lines.forEach((line, i) => {
        if (!covered.has(i + 1) && line.includes(spec.text)) {
          targets.push({ path, start: i + 1, end: i + 1, hash: bodyHash(stripComments(line).trim()), preview: preview(line, spec) });
        }
      });
    }
  }
  return targets;
}

/** 確認用の一覧（最大 maxLines 行）。 */
export function describeTargets(targets: PurgeTarget[], maxLines = 20): string {
  const lines = targets.slice(0, maxLines).map((t) => {
    const loc = t.start === t.end ? `${t.path}:${t.start}` : `${t.path}:${t.start}-${t.end}`;
    return `- ${loc}${t.id ? ` [c:${t.id}]` : ""} ${t.preview}`;
  });
  if (targets.length > maxLines) lines.push(`（ほか ${targets.length - maxLines}件）`);
  return lines.join("\n");
}

function sameTargets(a: PurgeTarget[], b: PurgeTarget[]): boolean {
  const key = (t: PurgeTarget) => `${t.path}:${t.start}:${t.end}:${t.hash}`;
  return a.length === b.length && a.map(key).sort().join("|") === b.map(key).sort().join("|");
}

/** git の作業ツリーの根（ストアを含むもの）を探す。 */
function gitRoot(dir: string): string | undefined {
  let d = resolve(dir);
  for (;;) {
    if (existsSync(join(d, ".git"))) return d;
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

export interface PurgeResult {
  removed: number;
  files: string[];
  ids: string[];
  /** 完了表示（範囲外の注意と git の手順を含む） */
  report: string;
}

/**
 * 確認済みの対象を物理削除する。
 * ロックの中で対象を探し直し、確認時と違えば何も消さずに中止する。
 */
export function executePurge(
  index: MemoryIndex,
  spec: PurgeSpec,
  confirmed: PurgeTarget[],
  now = new Date(),
  sessionDir = "~/.pi/agent/sessions/",
  method: PurgeMethod = "entry",
): PurgeResult {
  if (confirmed.length === 0) throw new Error("purge の対象がありません");
  if (method === "replace" && spec.mode !== "text") throw new Error("置換方式は文字列指定の purge でだけ使えます");
  const result = withLock(index.dir, () => {
    const current = findPurgeTargets(index.dir, spec);
    if (!sameTargets(current, confirmed)) {
      throw new Error("確認した後に正本が変わったため、purge を中止しました。もう一度実行してください");
    }
    const byFile = new Map<string, PurgeTarget[]>();
    for (const t of current) byFile.set(t.path, [...(byFile.get(t.path) ?? []), t]);
    const ts = now.toISOString();
    const edits: LedgerEvent[] = [];
    const norms = new Set<string>();
    for (const [path, targets] of byFile) {
      const abs = safeStorePath(index.dir, path);
      const text = readFileSync(abs, "utf8");
      const lines = text.split("\n");
      if (method === "entry") {
        // 本文は消えるので、蒸留の復活防止に使う正規化後のハッシュだけを残す（§24 追補13 の採用1）
        const starts = new Set(targets.map((t) => t.start));
        for (const e of parseEntries(path, text)) if (starts.has(e.start)) norms.add(normHash(e.body));
      }
      for (const t of [...targets].sort((a, b) => b.start - a.start)) {
        if (method === "replace" && spec.mode === "text") {
          for (let i = t.start - 1; i < t.end; i++) lines[i] = lines[i].split(spec.text).join(PURGED_MARK);
        } else {
          lines.splice(t.start - 1, t.end - t.start + 1);
        }
      }
      const next = lines.join("\n");
      atomicReplace(abs, next, sha256(text));
      if (method === "replace") {
        // 置換後の本文ハッシュを記録しておき、差分検出で「直接編集」として報告されないようにする
        const ids = new Set(targets.flatMap((t) => (t.id ? [t.id] : [])));
        for (const e of parseEntries(path, next)) {
          if (e.id && ids.has(e.id)) edits.push({ ev: "direct_edit", ts, id: e.id, path, hash: bodyHash(e.body) });
        }
      }
    }
    const ids = [...new Set(current.flatMap((t) => (t.id ? [t.id] : [])))];
    index.ledger.append([
      {
        ev: "purge",
        ts,
        mode: spec.mode,
        ...(method === "replace" ? { method } : {}),
        ids,
        hashes: current.map((t) => t.hash),
        ...(norms.size ? { norms: [...norms] } : {}),
        files: [...byFile.keys()],
      },
      ...edits,
    ]);
    return { removed: current.length, files: [...byFile.keys()], ids };
  });

  // SQLite の空きページに本文が残らないよう、索引はファイルごと作り直す
  index.resetFile();
  index.sync({ full: true });

  const git = gitRoot(index.dir);
  const report = [
    method === "replace"
      ? `purge 完了: ${result.removed}件の該当文字列を ${PURGED_MARK} に置き換えました（${result.files.join("、")}）。索引は作り直し、台帳に purge を記録しました（本文は記録していません）。`
      : `purge 完了: ${result.removed}件を ${result.files.join("、")} から削除しました。索引は作り直し、台帳に purge を記録しました（本文は記録していません）。`,
    `範囲外: pi のセッションファイル（${sessionDir}）と外部バックアップには、元の会話が残っています。`,
    git
      ? `git: ${git} の履歴にも残っています。書き換えは自動では行いません。手順の例: git filter-repo --replace-text <置換表>（共有済みなら force push と各複製の取り直しが必要）`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { ...result, report };
}
