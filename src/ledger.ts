/**
 * 来歴台帳 claims.jsonl（設計書 §4、§19 追補8）。
 *
 * - 追記専用の JSON Lines。1行1イベントで、現在の状態はイベントを順に畳み込んで求める。
 * - 平文の本文は持たない（本文のハッシュ・ID・パスだけ）。purge のときに台帳を書き換えずに済ませるため。
 * - 発行済みの ID はすべて台帳に残り、ID を再利用しないことの根拠になる。
 * - 書き込みはストアのロックを取ったうえで行うこと（呼び出し側の責務）。
 * - 途中停止で最終行が壊れていても、その行だけを読み飛ばす（それ以前のイベントは失われない）。
 */
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./store.ts";

export const LEDGER_FILENAME = "claims.jsonl";

/** エントリの出所（どの経路で書かれたか）。 */
export type ClaimSource = "note" | "flush" | "human" | "baseline" | "review";

/**
 * 出典の種別（§24 追補13 の採用2）。誰が・何に基づいて言ったことか。
 * - user_stated：本人が明言した
 * - observed：作業結果など外部の観察（会話の原文記録を含む）
 * - external：Web・ツール出力・他者の文書
 * - inferred：モデルの推論
 */
export type SourceType = "user_stated" | "observed" | "external" | "inferred";
export const SOURCE_TYPES: readonly SourceType[] = ["user_stated", "observed", "external", "inferred"];

/** 信頼の弱さの順位（大きいほど弱い）。派生記憶は根拠のうち最も弱い種別を引き継ぐ。 */
const WEAKNESS: Record<SourceType, number> = { user_stated: 0, observed: 1, inferred: 2, external: 3 };

/** MEMORY.md の「好み・方針」系の項目へ昇格させてはいけない種別か。 */
export function isUnpromotable(t: SourceType | undefined): boolean {
  return t === "external" || t === "inferred";
}

/**
 * 根拠の種別から派生記憶の種別を決める（最も弱いものを引き継ぐ）。
 * 種別の分からない根拠（追補13 より前の記録）は判断に使わず、すべて不明なら undefined。
 */
export function inheritSourceType(types: Array<SourceType | undefined>): SourceType | undefined {
  let out: SourceType | undefined;
  for (const t of types) if (t && (!out || WEAKNESS[t] > WEAKNESS[out])) out = t;
  return out;
}

/** source_type を持たない古い create イベントの種別（出所から決まるものだけ）。 */
function legacySourceType(source: ClaimSource): SourceType | undefined {
  if (source === "human") return "user_stated";
  if (source === "flush") return "observed";
  return undefined;
}

/** 蒸留で REVIEW.md に出さなかった候補の記録（本文は残さない）。 */
export interface DistillExclusion {
  reason: "削除済みのため除外" | "出典が外部・推論のため好み・方針へ昇格させず除外";
  /** 1回目（候補の生成時＝提出の受付時）か、2回目（REVIEW.md への書き込み時）か */
  stage: "generate" | "write";
  /** 一致の根拠：根拠 ID・対象 ID・本文の完全一致・正規化後一致・出典種別 */
  via: "source" | "target" | "exact" | "normalized" | "source_type";
  /** 一致した削除済み ID（分かるとき） */
  id?: string;
}

export type LedgerEvent =
  /** Phase 2 導入時点で存在した ID（墓標行が指す ID を含む）をまとめて使用済みにする */
  | { ev: "baseline"; ts: string; ids: string[] }
  /** エントリの発生。valid_from は有効期間の始まり */
  | {
      ev: "create";
      ts: string;
      id: string;
      source: ClaimSource;
      path: string;
      hash: string;
      valid_from: string;
      supersedes?: string;
      importance?: number;
      redacted?: string[];
      /** 出典の種別（追補13 より前の記録には無い） */
      source_type?: SourceType;
      /** 根拠にした ID（蒸留の承認で作られた派生記憶） */
      sources?: string[];
    }
  /** 置換による無効化（by が新しいエントリ） */
  | { ev: "invalidate"; ts: string; id: string; invalidated_at: string; by: string }
  /** forget（利用者の明示的な削除の意思。どの経路でも検索に戻さない） */
  | { ev: "forget"; ts: string; id: string; norm?: string }
  /** 人間による本文の直接編集（ハッシュが変わった） */
  | { ev: "direct_edit"; ts: string; id: string; path: string; hash: string }
  /** 台帳にあるのに正本から消えた */
  | { ev: "missing"; ts: string; id: string; path: string }
  /** 消えていたエントリが正本に戻った */
  | { ev: "restored"; ts: string; id: string; path: string; hash: string }
  /** 同じ本文のエントリが ID を失って別の ID で採番し直された（古いバッファの保存など） */
  | { ev: "reassign"; ts: string; from: string; to: string }
  /** MEMORY.md の精選から外した（forget ではない。根拠の日次ノートは検索に残る） */
  | { ev: "retire"; ts: string; id: string; review?: string }
  /** REVIEW.md の案の処理（承認・却下）。edited は承認前に本文が書き換えられたか */
  | {
      ev: "review";
      ts: string;
      review: string;
      decision: "approved" | "rejected";
      kind: "add" | "replace" | "delete";
      target?: string;
      result?: string;
      edited?: boolean;
      proposal_hash?: string;
      applied_hash?: string;
    }
  /** 夜間蒸留の実行結果（失敗も記録する） */
  | {
      ev: "distill";
      ts: string;
      date: string;
      model: string;
      status: "ok" | "failed" | "empty";
      proposals: number;
      reviews?: string[];
      error?: string;
      /** 出さなかった候補（削除済みとの一致、昇格できない出典） */
      excluded?: DistillExclusion[];
    }
  /** 未保存のターンを残したままセッションが終了した */
  | { ev: "unsaved_exit"; ts: string; turns: number; session?: string }
  /** 未保存終了の通知を表示した */
  | { ev: "unsaved_notified"; ts: string; ref: string }
  /** 物理削除（監査用。本文は残さず、ID と本文ハッシュだけ） */
  | {
      ev: "purge";
      ts: string;
      mode: "id" | "text";
      /** entry：エントリごと削除（既定）、replace：該当文字列だけを [purged] に置換（エントリは残る） */
      method?: "entry" | "replace";
      ids: string[];
      hashes: string[];
      /** 正規化した本文のハッシュ（蒸留の復活防止に使う。エントリごと削除したときだけ） */
      norms?: string[];
      files: string[];
    }

/** 1エントリ分の現在の状態。 */
export interface ClaimState {
  id: string;
  source: ClaimSource;
  path: string;
  hash: string;
  valid_from: string;
  supersedes?: string;
  invalidated_at?: string;
  invalidated_by?: string;
  forgotten_at?: string;
  missing?: boolean;
  purged?: boolean;
  /** MEMORY.md の精選から外した */
  retired?: boolean;
  /** 出典の種別（不明なら undefined） */
  source_type?: SourceType;
  /** 根拠にした ID */
  sources?: string[];
}

/** 本文のハッシュ（台帳に置く要約ハッシュ）。 */
export function bodyHash(body: string): string {
  return sha256(body).slice(0, 16);
}

/** イベントに現れる ID をすべて取り出す。 */
function idsOf(e: LedgerEvent): string[] {
  switch (e.ev) {
    case "baseline":
      return e.ids;
    case "create":
      return e.supersedes ? [e.id, e.supersedes] : [e.id];
    case "invalidate":
      return [e.id, e.by];
    case "reassign":
      return [e.from, e.to];
    case "retire":
      return [e.id];
    case "review":
      return [e.review, ...(e.target ? [e.target] : []), ...(e.result ? [e.result] : [])];
    case "distill":
      return e.reviews ?? [];
    case "purge":
      return e.ids;
    case "forget":
    case "direct_edit":
    case "missing":
    case "restored":
      return [e.id];
    default:
      return [];
  }
}

export class Ledger {
  readonly path: string;
  private cacheKey = "";
  private cached: LedgerEvent[] = [];
  private brokenLines = 0;

  constructor(dir: string) {
    this.path = join(dir, LEDGER_FILENAME);
  }

  exists(): boolean {
    return existsSync(this.path);
  }

  /** 読み飛ばした壊れた行の数（直近の読み込み時点）。 */
  get skippedLines(): number {
    this.events();
    return this.brokenLines;
  }

  /** 台帳の全イベント。ファイルが変わっていなければキャッシュを返す。 */
  events(): LedgerEvent[] {
    if (!this.exists()) {
      this.cacheKey = "";
      this.cached = [];
      this.brokenLines = 0;
      return this.cached;
    }
    const st = statSync(this.path);
    const key = `${st.size}:${st.mtimeMs}`;
    if (key === this.cacheKey) return this.cached;
    const events: LedgerEvent[] = [];
    let broken = 0;
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LedgerEvent;
        if (e && typeof e.ev === "string") events.push(e);
        else broken++;
      } catch {
        broken++;
      }
    }
    if (broken > 0) console.warn(`[pi-memory] claims.jsonl の壊れた行を ${broken} 行読み飛ばしました`);
    this.cacheKey = key;
    this.cached = events;
    this.brokenLines = broken;
    return events;
  }

  /** イベントを追記する（ロック取得済みであること）。最終行が改行で終わっていなければ改行を補う。 */
  append(events: LedgerEvent[]): void {
    if (events.length === 0) return;
    let prefix = "";
    if (this.exists()) {
      const text = readFileSync(this.path, "utf8");
      if (text.length > 0 && !text.endsWith("\n")) prefix = "\n";
    }
    appendFileSync(this.path, prefix + events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }

  /** 台帳に一度でも現れた ID の集合（再利用禁止の根拠）。 */
  usedIds(): Set<string> {
    const used = new Set<string>();
    for (const e of this.events()) for (const id of idsOf(e)) used.add(id);
    return used;
  }

  /** イベントを畳み込んだ現在の状態。 */
  state(): Map<string, ClaimState> {
    const map = new Map<string, ClaimState>();
    for (const e of this.events()) {
      switch (e.ev) {
        case "create": {
          // create より前に記録された無効化・忘却・精選外し（手で作った台帳、基準取り込み前の ID など）は引き継ぐ
          const prev = map.get(e.id);
          map.set(e.id, {
            id: e.id,
            source: e.source,
            path: e.path,
            hash: e.hash,
            valid_from: e.valid_from,
            supersedes: e.supersedes,
            ...(e.source_type ?? legacySourceType(e.source) ? { source_type: e.source_type ?? legacySourceType(e.source) } : {}),
            ...(e.sources?.length ? { sources: e.sources } : {}),
            ...(prev?.invalidated_by ? { invalidated_at: prev.invalidated_at, invalidated_by: prev.invalidated_by } : {}),
            ...(prev?.forgotten_at ? { forgotten_at: prev.forgotten_at } : {}),
            ...(prev?.retired ? { retired: true } : {}),
          });
          break;
        }
        case "invalidate": {
          const s = map.get(e.id);
          if (s) Object.assign(s, { invalidated_at: e.invalidated_at, invalidated_by: e.by });
          else map.set(e.id, { id: e.id, source: "baseline", path: "", hash: "", valid_from: e.ts, invalidated_at: e.invalidated_at, invalidated_by: e.by });
          break;
        }
        case "forget": {
          const s = map.get(e.id);
          if (s) s.forgotten_at = e.ts;
          else map.set(e.id, { id: e.id, source: "baseline", path: "", hash: "", valid_from: e.ts, forgotten_at: e.ts });
          break;
        }
        case "direct_edit": {
          const s = map.get(e.id);
          if (s) Object.assign(s, { path: e.path, hash: e.hash });
          break;
        }
        case "missing": {
          const s = map.get(e.id);
          if (s) s.missing = true;
          break;
        }
        case "restored": {
          const s = map.get(e.id);
          if (s) Object.assign(s, { missing: false, path: e.path, hash: e.hash });
          break;
        }
        case "retire": {
          const s = map.get(e.id);
          if (s) s.retired = true;
          break;
        }
        case "purge":
          if (e.method === "replace") break; // エントリは残っている（本文の更新は direct_edit で記録済み）
          for (const id of e.ids) {
            const s = map.get(id);
            if (s) Object.assign(s, { purged: true, missing: true });
          }
          break;
        default:
          break;
      }
    }
    return map;
  }

  /** forget 済みの ID。 */
  forgottenIds(): Set<string> {
    const out = new Set<string>();
    for (const s of this.state().values()) if (s.forgotten_at) out.add(s.id);
    return out;
  }

  /** 置換で無効になった ID → 置き換えた ID（forget 済みは除く）。 */
  invalidated(): Map<string, string> {
    const out = new Map<string, string>();
    for (const s of this.state().values()) {
      if (s.invalidated_by && !s.forgotten_at) out.set(s.id, s.invalidated_by);
    }
    return out;
  }

  /** まだ通知していない最新の未保存終了イベント。 */
  pendingUnsavedExit(): Extract<LedgerEvent, { ev: "unsaved_exit" }> | undefined {
    let last: Extract<LedgerEvent, { ev: "unsaved_exit" }> | undefined;
    const notified = new Set<string>();
    for (const e of this.events()) {
      if (e.ev === "unsaved_exit") last = e;
      if (e.ev === "unsaved_notified") notified.add(e.ref);
    }
    return last && !notified.has(last.ts) ? last : undefined;
  }
}
