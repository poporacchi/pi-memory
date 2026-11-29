/**
 * SQLite（FTS5 trigram）による索引（設計書 §4）。
 *
 * 索引は正本の Markdown からいつでも作り直せるキャッシュであり、記憶の正本ではない。
 * 再構築のたびに、ID のないエントリへ ID を採番して正本へ書き戻す（ロックの下で行う）。
 */
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assignIds, dailyDate, parseEntries, type Entry } from "./entries.ts";
import { Ledger, bodyHash, type LedgerEvent } from "./ledger.ts";
import {
  ConflictError,
  INDEX_FILENAME,
  atomicReplace,
  cleanupTempFiles,
  listSourceFiles,
  safeStorePath,
  sha256,
  withLock,
} from "./store.ts";

const SCHEMA_VERSION = "1";

/** 索引に入っているエントリ1件。 */
export interface IndexedEntry {
  path: string;
  start: number;
  end: number;
  id: string | null;
  importance: number | null;
  date: string | null;
  body: string;
}

/** 正本と台帳の差分（再構築時に検出して台帳へ記録したもの）。 */
export interface LedgerDiff {
  /** Phase 2 導入時に基準として取り込んだ ID の数 */
  baseline: number;
  /** 台帳にない手書きエントリ */
  added: string[];
  /** 本文が直接編集されたエントリ */
  edited: string[];
  /** 台帳にあるのに正本から消えたエントリ */
  missing: string[];
  /** 消えていたが正本に戻ったエントリ */
  restored: string[];
  /** 同じ本文のまま ID が付け直されたエントリ [旧, 新] */
  reassigned: Array<[string, string]>;
}

export interface SyncStats {
  files: number;
  reindexed: number;
  removed: number;
  idsAssigned: number;
  entries: number;
  diff: LedgerDiff;
}

/** 差分が1件でもあるか（baseline を除く）。 */
export function hasDiff(d: LedgerDiff): boolean {
  return d.added.length + d.edited.length + d.missing.length + d.restored.length + d.reassigned.length > 0;
}

const MAX_CONFLICT_RETRIES = 3;

export class MemoryIndex {
  readonly dir: string;
  readonly ledger: Ledger;
  db: DatabaseSync;

  constructor(dir: string) {
    this.dir = dir;
    this.ledger = new Ledger(dir);
    this.db = MemoryIndex.open(join(dir, INDEX_FILENAME));
  }

  /**
   * 索引ファイルを消して開き直す（purge 用）。
   * DELETE だけでは SQLite の空きページに本文が残り得るため、ファイルごと作り直す。
   */
  resetFile(): void {
    this.db.close();
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const p = join(this.dir, INDEX_FILENAME + suffix);
      if (existsSync(p)) unlinkSync(p);
    }
    this.db = MemoryIndex.open(join(this.dir, INDEX_FILENAME));
  }

  /** 索引を開く。壊れていれば捨てて作り直す（索引はキャッシュなので正本は失われない）。 */
  private static open(path: string): DatabaseSync {
    try {
      const db = new DatabaseSync(path);
      MemoryIndex.ensureSchema(db);
      return db;
    } catch (e) {
      console.warn(`[pi-memory] 索引を開けなかったため作り直します: ${(e as Error).message}`);
      if (existsSync(path)) unlinkSync(path);
      const db = new DatabaseSync(path);
      MemoryIndex.ensureSchema(db);
      return db;
    }
  }

  private static ensureSchema(db: DatabaseSync): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, mtime_ms REAL, size INTEGER);
      CREATE TABLE IF NOT EXISTS entries (
        rid INTEGER PRIMARY KEY, path TEXT NOT NULL, start_line INTEGER, end_line INTEGER,
        id TEXT, importance INTEGER, date TEXT, body TEXT NOT NULL, forgets TEXT
      );
      CREATE INDEX IF NOT EXISTS entries_path ON entries(path);
      CREATE INDEX IF NOT EXISTS entries_id ON entries(id);
      CREATE INDEX IF NOT EXISTS entries_forgets ON entries(forgets);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(body, tokenize = 'trigram');
      CREATE TABLE IF NOT EXISTS access (id TEXT PRIMARY KEY, last_at TEXT NOT NULL);
    `);
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as
      | { value: string }
      | undefined;
    if (row && row.value !== SCHEMA_VERSION) throw new Error(`索引のスキーマが古い: ${row.value}`);
    if (!row) db.prepare("INSERT INTO meta VALUES ('schema', ?)").run(SCHEMA_VERSION);
  }

  close(): void {
    this.db.close();
  }

  /**
   * 正本と索引を同期する。
   * 既定は mtime・サイズが変わったファイルだけを取り込む差分同期。full なら全件を作り直す。
   */
  sync(options: { full?: boolean } = {}): SyncStats {
    withLock(this.dir, () => cleanupTempFiles(this.dir));
    if (options.full) this.clear();

    const files = listSourceFiles(this.dir);
    const known = new Map(
      (this.db.prepare("SELECT path, mtime_ms, size FROM files").all() as Array<{
        path: string;
        mtime_ms: number;
        size: number;
      }>).map((r) => [r.path, r]),
    );

    let removed = 0;
    for (const path of known.keys()) {
      if (!files.includes(path)) {
        this.deleteFile(path);
        removed++;
      }
    }

    const changed = files.filter((path) => {
      const st = statSync(safeStorePath(this.dir, path));
      const row = known.get(path);
      return !row || row.mtime_ms !== st.mtimeMs || row.size !== st.size;
    });
    // 変わったファイルの古い行を先に消してから ID の重複を判定する（ファイル間の移動を誤検出しない）
    for (const path of changed) this.deleteEntries(path);

    let idsAssigned = 0;
    for (const path of changed) idsAssigned += this.indexFile(path);

    const needReconcile = options.full || changed.length > 0 || removed > 0 || !this.ledger.exists();
    const diff = needReconcile ? withLock(this.dir, () => this.reconcile()) : emptyDiff();
    const entries = (this.db.prepare("SELECT count(*) AS n FROM entries").get() as { n: number }).n;
    return { files: files.length, reindexed: changed.length, removed, idsAssigned, entries, diff };
  }

  /**
   * 正本（索引に入った現在のエントリ）と台帳を突き合わせ、差分をイベントとして台帳へ追記する（ロック取得済みであること）。
   * 台帳がまだ無ければ、現存する ID と墓標行が指す ID をすべて「基準」として取り込む。
   */
  private reconcile(): LedgerDiff {
    const diff = emptyDiff();
    const ts = new Date().toISOString();
    const current = new Map<string, { path: string; hash: string }>();
    for (const r of this.db.prepare("SELECT id, path, body FROM entries WHERE id IS NOT NULL").all() as Array<{
      id: string;
      path: string;
      body: string;
    }>) {
      if (!current.has(r.id)) current.set(r.id, { path: r.path, hash: bodyHash(r.body) });
    }

    if (!this.ledger.exists()) {
      const ids = new Set(current.keys());
      for (const r of this.db.prepare("SELECT DISTINCT forgets FROM entries WHERE forgets IS NOT NULL").all() as Array<{
        forgets: string;
      }>) ids.add(r.forgets);
      const events: LedgerEvent[] = [{ ev: "baseline", ts, ids: [...ids].sort() }];
      for (const [id, c] of current) {
        events.push({ ev: "create", ts, id, source: "baseline", path: c.path, hash: c.hash, valid_from: ts });
      }
      this.ledger.append(events);
      this.ledger.append(this.tombstoneForgets(ts));
      diff.baseline = ids.size;
      return diff;
    }

    const state = this.ledger.state();
    const events: LedgerEvent[] = [];
    const vanished = [...state.values()].filter((s) => !s.missing && !s.purged && !s.retired && s.path && !current.has(s.id));
    const vanishedByHash = new Map(vanished.map((s) => [`${s.path}\0${s.hash}`, s.id]));
    const reassignedFrom = new Set<string>();

    for (const [id, c] of current) {
      const s = state.get(id);
      if (!s || (!s.path && !s.hash)) {
        events.push({ ev: "create", ts, id, source: "human", path: c.path, hash: c.hash, valid_from: ts, source_type: "user_stated" });
        const from = vanishedByHash.get(`${c.path}\0${c.hash}`);
        if (from && !reassignedFrom.has(from)) {
          reassignedFrom.add(from);
          events.push({ ev: "reassign", ts, from, to: id });
          diff.reassigned.push([from, id]);
        } else {
          diff.added.push(id);
        }
      } else if (s.missing) {
        events.push({ ev: "restored", ts, id, path: c.path, hash: c.hash });
        diff.restored.push(id);
      } else if (s.hash !== c.hash || s.path !== c.path) {
        events.push({ ev: "direct_edit", ts, id, path: c.path, hash: c.hash });
        diff.edited.push(id);
      }
    }
    for (const s of vanished) {
      events.push({ ev: "missing", ts, id: s.id, path: s.path });
      if (!reassignedFrom.has(s.id)) diff.missing.push(s.id);
    }
    this.ledger.append(events);
    this.ledger.append(this.tombstoneForgets(ts));
    return diff;
  }

  /**
   * 墓標行（Phase 1 形式、または人間が書いたもの）が指す ID のうち、台帳でまだ忘却済みになっていないものの forget イベント。
   * 墓標行による忘却を台帳にも残し、墓標行が後で消されても忘却が失われないようにする。
   */
  private tombstoneForgets(ts: string): LedgerEvent[] {
    const already = this.ledger.forgottenIds();
    const rows = this.db.prepare("SELECT DISTINCT forgets FROM entries WHERE forgets IS NOT NULL").all() as Array<{
      forgets: string;
    }>;
    return rows.filter((r) => !already.has(r.forgets)).map((r) => ({ ev: "forget" as const, ts, id: r.forgets }));
  }

  /** 索引の中身をすべて消す（正本には触れない）。 */
  private clear(): void {
    this.db.exec("DELETE FROM entries; DELETE FROM fts; DELETE FROM files;");
  }

  private deleteEntries(path: string): void {
    this.db.prepare("DELETE FROM fts WHERE rowid IN (SELECT rid FROM entries WHERE path = ?)").run(path);
    this.db.prepare("DELETE FROM entries WHERE path = ?").run(path);
  }

  private deleteFile(path: string): void {
    this.deleteEntries(path);
    this.db.prepare("DELETE FROM files WHERE path = ?").run(path);
  }

  /**
   * ID が索引内（他のファイル）で使われているか。
   * 墓標行が指す ID も使用済みとみなす（対象のエントリが消された後に同じ ID を新しいエントリへ
   * 採番すると、古い墓標が新しいエントリを巻き込むため）。
   */
  /**
   * 正本に既に書かれている ID を、そのまま持ち続けてはいけないか。
   * - 他のファイルで使われている（索引の古い行は同期前に消してある）
   * - 忘却済み・purge 済みの ID が、台帳に記録された本文と違う内容のエントリに付いている
   *   （新しいエントリによる流用。同じ本文なら忘却済みのエントリそのものなので付け替えない。
   *   付け替えると、忘却したものが新しい ID で検索に戻ってしまう）
   * 単に正本から消えていただけの ID（missing）は、戻ってきたものとして持ち続けてよい。
   */
  idConflicts(id: string, path: string, entry?: Entry): boolean {
    if (this.db.prepare("SELECT 1 FROM entries WHERE id = ? AND path <> ? LIMIT 1").get(id, path)) return true;
    if (!entry) return false;
    const s = this.ledger.state().get(id);
    const retired = !!(s?.forgotten_at || s?.purged) || this.isForgotten(id);
    if (!retired) return false;
    // 本文ハッシュが台帳に無い（Phase 2 の初回同期前）なら、忘却したものを戻さない側に倒して付け替えない
    return !!s?.hash && s.hash !== bodyHash(entry.body);
  }

  /** 新しい ID として発行できないか（台帳に一度でも現れた ID、索引にある ID・墓標が指す ID）。 */
  idInUse(id: string): boolean {
    if (this.ledger.usedIds().has(id)) return true;
    return (
      this.db.prepare("SELECT 1 FROM entries WHERE id = ? OR forgets = ? LIMIT 1").get(id, id) !== undefined
    );
  }

  /**
   * 1ファイルを読み、ID のないエントリへ採番して書き戻し、索引へ入れる。
   * 書き戻しはロックの下で行い、直前に正本が変わっていたら読み直してやり直す。
   * 戻り値は採番した ID の数。
   */
  private indexFile(path: string): number {
    const abs = safeStorePath(this.dir, path);
    return withLock(this.dir, () => {
      for (let attempt = 0; attempt < MAX_CONFLICT_RETRIES; attempt++) {
        const before = statSync(abs);
        const text = readFileSync(abs, "utf8");
        const result = assignIds(
          path,
          text,
          (id, entry) => this.idConflicts(id, path, entry),
          (id) => this.idInUse(id),
        );
        let st = before;
        if (result.assigned > 0) {
          try {
            atomicReplace(abs, result.text, sha256(text));
          } catch (e) {
            if (e instanceof ConflictError) continue;
            throw e;
          }
          st = statSync(abs);
        }
        this.insertFile(path, parseEntries(path, result.text), st.mtimeMs, st.size);
        return result.assigned;
      }
      throw new Error(`${path} の書き戻しが編集と ${MAX_CONFLICT_RETRIES} 回衝突したため中止しました`);
    });
  }

  private insertFile(path: string, entries: Entry[], mtimeMs: number, size: number): void {
    const date = dailyDate(path) ?? null;
    const insEntry = this.db.prepare(
      "INSERT INTO entries (path, start_line, end_line, id, importance, date, body, forgets) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const insFts = this.db.prepare("INSERT INTO fts (rowid, body) VALUES (?, ?)");
    this.db.exec("BEGIN");
    try {
      for (const e of entries) {
        const { lastInsertRowid } = insEntry.run(
          path, e.start, e.end, e.id ?? null, e.importance ?? null, date, e.body, e.forgets ?? null,
        );
        if (!e.forgets) insFts.run(lastInsertRowid, e.body);
      }
      this.db
        .prepare("INSERT OR REPLACE INTO files (path, mtime_ms, size) VALUES (?, ?, ?)")
        .run(path, mtimeMs, size);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** 忘却済み（Phase 1 の墓標行、または台帳の forget イベント）の ID か。 */
  isForgotten(id: string): boolean {
    if (this.ledger.forgottenIds().has(id)) return true;
    return this.db.prepare("SELECT 1 FROM entries WHERE forgets = ? LIMIT 1").get(id) !== undefined;
  }

  /** 忘却済み ID の一覧（墓標行と台帳の両方）。 */
  forgottenIds(): Set<string> {
    const rows = this.db.prepare("SELECT DISTINCT forgets FROM entries WHERE forgets IS NOT NULL").all() as Array<{
      forgets: string;
    }>;
    const out = this.ledger.forgottenIds();
    for (const r of rows) out.add(r.forgets);
    return out;
  }

  /** 置換で無効になった ID → 置き換えた ID（忘却済みは除く）。 */
  invalidated(): Map<string, string> {
    const forgotten = this.forgottenIds();
    const out = new Map<string, string>();
    for (const [id, by] of this.ledger.invalidated()) if (!forgotten.has(id)) out.set(id, by);
    return out;
  }

  /** 注入・検索で隠す ID（忘却済み＋置換で無効になったもの）。 */
  hiddenIds(): Set<string> {
    const out = this.forgottenIds();
    for (const id of this.ledger.invalidated().keys()) out.add(id);
    return out;
  }

  /**
   * search・get で返した記録の最終参照日時を残す（MEMORY.md の降格候補を選ぶ手がかり。§24 追補13 の採用3）。
   * 索引側の補助情報なので、索引を作り直すと消える。消えたときは「参照の記録なし」として作成日時で判断する。
   */
  touch(ids: Iterable<string | null>, now = new Date()): void {
    const stmt = this.db.prepare(
      "INSERT INTO access (id, last_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET last_at = excluded.last_at",
    );
    const at = now.toISOString();
    for (const id of new Set(ids)) if (id) stmt.run(id, at);
  }

  /** ID → 最終参照日時（ISO 文字列）。 */
  lastAccess(): Map<string, string> {
    const rows = this.db.prepare("SELECT id, last_at FROM access").all() as Array<{ id: string; last_at: string }>;
    return new Map(rows.map((r) => [r.id, r.last_at]));
  }

  /** ID でエントリを引く（墓標行自体は除く）。 */
  findById(id: string): IndexedEntry | undefined {
    return this.db
      .prepare(
        `SELECT path, start_line AS start, end_line AS end, id, importance, date, body
         FROM entries WHERE id = ? AND forgets IS NULL LIMIT 1`,
      )
      .get(id) as IndexedEntry | undefined;
  }
}

function emptyDiff(): LedgerDiff {
  return { baseline: 0, added: [], edited: [], missing: [], restored: [], reassigned: [] };
}
