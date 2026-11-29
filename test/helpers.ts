/** テスト用の補助関数。一時ディレクトリにストアを作る。 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MemoryIndex } from "../src/index-db.ts";
import { ensureStore } from "../src/store.ts";

/** 空のストアを作り、そのディレクトリを返す。 */
export function makeStore(): string {
  const dir = join(mkdtempSync(join(process.env.TEST_TMPDIR ?? tmpdir(), "pi-memory-")), ".pi-memory");
  ensureStore(dir);
  return dir;
}

/** ストア内にファイルを書く（人間の編集の代わり）。 */
export function writeStoreFile(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

export function readStoreFile(dir: string, rel: string): string {
  return readFileSync(join(dir, rel), "utf8");
}

export function openIndex(dir: string): MemoryIndex {
  return new MemoryIndex(dir);
}

/** テストで使う固定の日時（2026-11-28 09:30、ローカル時刻）。 */
export const NOW = new Date(2026, 10, 28, 9, 30);
export const TODAY = "memory/2026-11-28.md";
