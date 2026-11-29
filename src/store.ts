/**
 * 記憶ストアのファイル操作（設計書 §4・§9）。
 *
 * - ストアの場所の解決とパス検証（`.pi-memory/` の外へは書かない）
 * - ストア直下のロックファイル1つによる書き込みの排他制御
 * - ハッシュ比較つきの原子的な書き戻し（一時ファイル → rename）
 * - 日次ノートへの追記（追記専用）
 */
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const STORE_DIRNAME = ".pi-memory";
export const LOCK_FILENAME = ".lock";
export const INDEX_FILENAME = "index.sqlite";

/** 書き戻しの直前に正本が変わっていたことを表す例外。 */
export class ConflictError extends Error {
  constructor(path: string) {
    super(`書き戻しの直前に ${path} が変更されたため中止しました`);
    this.name = "ConflictError";
  }
}

/**
 * ストアのディレクトリを決める。
 * 環境変数 PI_MEMORY_DIR があればそれを、なければ `<cwd>/.pi-memory` を使う。
 */
export function resolveStoreDir(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const fixed = env.PI_MEMORY_DIR?.trim();
  if (fixed) return resolve(fixed);
  return join(resolve(cwd), STORE_DIRNAME);
}

/** ストアが存在するか（MEMORY.md か memory/ があるか）。 */
export function storeExists(dir: string): boolean {
  return existsSync(join(dir, "MEMORY.md")) || existsSync(join(dir, "memory"));
}

/** ストアのディレクトリ構成（§4）を作る。既存ファイルには触れない。 */
export function ensureStore(dir: string): void {
  mkdirSync(join(dir, "memory"), { recursive: true });
  mkdirSync(join(dir, "people"), { recursive: true });
}

/**
 * ストア内の相対パスを絶対パスに変換し、ストアの外を指していないか検証する。
 * シンボリックリンク経由の脱出も、実在する範囲で realpath により検出する。
 */
export function safeStorePath(dir: string, rel: string): string {
  if (!rel || isAbsolute(rel)) throw new Error(`ストア内の相対パスを指定してください: ${rel}`);
  const root = resolve(dir);
  const abs = resolve(root, rel);
  if (!isInside(root, abs)) throw new Error(`ストアの外を指すパスは使えません: ${rel}`);
  if (existsSync(abs) && existsSync(root)) {
    const realRoot = realpathSync(root);
    if (!isInside(realRoot, realpathSync(abs))) {
      throw new Error(`ストアの外を指すパスは使えません: ${rel}`);
    }
  }
  return abs;
}

function isInside(root: string, abs: string): boolean {
  const r = relative(root, abs);
  return r !== "" && !r.startsWith("..") && !isAbsolute(r) && !r.split(sep).includes("..");
}

/** ストアにある正本の Markdown を相対パスで列挙する（MEMORY.md、memory/、people/）。 */
export function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  if (existsSync(join(dir, "MEMORY.md"))) out.push("MEMORY.md");
  for (const sub of ["memory", "people"]) {
    const d = join(dir, sub);
    if (!existsSync(d)) continue;
    for (const name of readdirSync(d).sort()) {
      if (name.endsWith(".md") && !name.startsWith(".")) out.push(`${sub}/${name}`);
    }
  }
  return out;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 同期的に ms ミリ秒待つ（ロック待ち用）。 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 持ち主のプロセスが死んでいるロックファイルなら取り除く。取り除いたら true。 */
function removeStaleLock(lockPath: string): boolean {
  let pid = NaN;
  try {
    pid = Number(JSON.parse(readFileSync(lockPath, "utf8")).pid);
  } catch {
    // 書きかけのロックファイルは、十分に古い場合だけ放棄とみなす
    try {
      if (Date.now() - statSync(lockPath).mtimeMs < 10_000) return false;
    } catch {
      return true;
    }
  }
  if (Number.isFinite(pid) && pidAlive(pid)) return false;
  try {
    unlinkSync(lockPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return true;
}

/**
 * ストア直下のロックファイルを取って fn を実行する（§9 の排他制御）。
 * ロックが取れなければ timeoutMs まで待ち、超えたら例外にする。
 * 持ち主のプロセスが既に終了しているロック（途中停止の残骸）は取り除く。
 */
export function withLock<T>(dir: string, fn: () => T, timeoutMs = 5_000): T {
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, LOCK_FILENAME);
  const deadline = Date.now() + timeoutMs;
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(lockPath, "wx");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (removeStaleLock(lockPath)) continue;
      if (Date.now() > deadline) {
        throw new Error(`ストアのロックを ${timeoutMs}ms 以内に取得できませんでした: ${lockPath}`);
      }
      sleepSync(50);
    }
  }
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
    closeSync(fd);
    return fn();
  } finally {
    unlinkSync(lockPath);
  }
}

/**
 * 正本を原子的に書き換える（ロック取得済みであること）。
 * rename の直前に正本を読み直し、expectedHash と違えば ConflictError を投げて何も変えない。
 * 一時ファイルは .md で終わらない名前にし、途中停止しても正本の列挙に混ざらないようにする。
 */
export function atomicReplace(absPath: string, content: string, expectedHash: string): void {
  const tmp = join(dirname(absPath), `.${absPath.split(sep).pop()}.pi-tmp-${process.pid}`);
  const fd = openSync(tmp, "w", statSync(absPath).mode & 0o7777);
  try {
    fchmodSync(fd, statSync(absPath).mode & 0o7777);
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    const current = readFileSync(absPath, "utf8");
    if (sha256(current) !== expectedHash) throw new ConflictError(absPath);
    renameSync(tmp, absPath);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // rename 済みなら一時ファイルはもう無い
    }
    throw e;
  }
}

/** 途中停止で残った一時ファイルを掃除する。 */
export function cleanupTempFiles(dir: string): void {
  for (const sub of [".", "memory", "people"]) {
    const d = join(dir, sub);
    if (!existsSync(d)) continue;
    for (const name of readdirSync(d)) {
      if (/\.pi-tmp-\d+$/.test(name)) unlinkSync(join(d, name));
    }
  }
}

/** ローカル時刻での日付（YYYY-MM-DD）と時刻（HH:MM）。 */
export function localStamp(now: Date): { date: string; time: string } {
  const p = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`,
    time: `${p(now.getHours())}:${p(now.getMinutes())}`,
  };
}

/** 日次ノートの相対パス。 */
export function dailyNotePath(date: string): string {
  return `memory/${date}.md`;
}

/**
 * 日次ノートに1エントリ分のテキストを追記する（ロック取得済みであること）。
 * 既存の行には一切触れない。ファイルが改行で終わっていなければ改行を補ってから追記する。
 */
export function appendToDaily(dir: string, date: string, block: string): string {
  ensureStore(dir);
  const rel = dailyNotePath(date);
  const abs = safeStorePath(dir, rel);
  let prefix = "";
  if (!existsSync(abs)) {
    writeFileSync(abs, `# ${date}\n\n`, { flag: "wx" });
  } else {
    const text = readFileSync(abs, "utf8");
    if (text.length > 0 && !text.endsWith("\n")) prefix = "\n";
    // 途中で止まったフラッシュの囲み（終了行なし）があれば、追記分が吸い込まれないよう先に閉じる
    const lastStart = text.search(/^<!--\s*flush\b[^\n]*$(?![\s\S]*^<!--\s*flush\b)/m);
    if (lastStart >= 0 && !/^<!--\s*\/flush\s*-->\s*$/m.test(text.slice(lastStart))) {
      prefix += "<!-- /flush -->\n";
    }
  }
  appendFileSync(abs, prefix + block.replace(/\n*$/, "\n"));
  return rel;
}
