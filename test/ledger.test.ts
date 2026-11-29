/**
 * Phase 2 受け入れ条件：
 * - 使用済み ID が台帳に残ること（墓標行と対象エントリの両方を人間が消しても、その ID を再利用しない）
 * - 差分検出が働くこと（台帳にない手書きエントリと、正本から消えたエントリを再構築時に検出・報告する）
 * - 途中で止めても台帳が壊れないこと
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseEntries } from "../src/entries.ts";
import { Ledger, type LedgerEvent } from "../src/ledger.ts";
import { forget, note } from "../src/ops.ts";
import { search } from "../src/search.ts";
import { NOW, TODAY, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

function events(dir: string): LedgerEvent[] {
  const p = join(dir, "claims.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("初回の同期で、現存する ID と墓標が指す ID を基準として台帳に取り込む", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 残る項目 <!-- c:11111111 -->\n");
  writeStoreFile(dir, TODAY, "# 2026-11-28\n\n- [forget] c:22222222 (09:00) <!-- c:33333333 -->\n");
  const idx = openIndex(dir);
  const st = idx.sync();
  assert.equal(st.diff.baseline, 3);
  const [baseline] = events(dir);
  assert.deepEqual(baseline.ev === "baseline" && baseline.ids, ["11111111", "22222222", "33333333"]);
  assert.equal(idx.sync().diff.baseline, 0, "2回目は取り込まない");
});

test("墓標行と対象エントリの両方を人間が消しても、その ID は新しいエントリに使われない", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 消される項目 <!-- c:aaaaaaaa -->\n");
  writeStoreFile(dir, TODAY, "# 2026-11-28\n\n- [forget] c:aaaaaaaa (09:00) <!-- c:bbbbbbbb -->\n");
  const idx = openIndex(dir);
  idx.sync();
  // 人間が両方の行を消す
  writeStoreFile(dir, "MEMORY.md", "");
  writeStoreFile(dir, TODAY, "# 2026-11-28\n\n");
  idx.sync();
  assert.ok(idx.idInUse("aaaaaaaa") && idx.idInUse("bbbbbbbb"), "台帳に残っている");
  // 同じ ID を書いた新しいエントリは付け替えられる
  writeStoreFile(dir, "MEMORY.md", "- 新しい項目 <!-- c:aaaaaaaa -->\n");
  idx.sync();
  const [e] = parseEntries("MEMORY.md", readStoreFile(dir, "MEMORY.md"));
  assert.notEqual(e.id, "aaaaaaaa");
  assert.equal(search(idx, "新しい項目").total, 1);
});

test("忘却しただけで正本に残っているエントリは、別のファイルを編集しても ID を保ち、検索に戻らない", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 忘れたい記憶 <!-- c:aaaaaaaa -->\n- 普通の記憶 <!-- c:cccccccc -->\n");
  const idx = openIndex(dir);
  idx.sync();
  forget(idx, "c:aaaaaaaa", "", NOW);
  writeStoreFile(dir, "MEMORY.md", `${readStoreFile(dir, "MEMORY.md")}- 足した記憶\n`);
  idx.sync();
  assert.match(readStoreFile(dir, "MEMORY.md"), /- 忘れたい記憶 <!-- c:aaaaaaaa -->/);
  assert.equal(search(idx, "忘れたい記憶").total, 0);
});

test("新しい ID の発行は、台帳に一度でも現れた ID を避ける", () => {
  const dir = makeStore();
  const idx = openIndex(dir);
  idx.sync();
  const fake: LedgerEvent = { ev: "baseline", ts: "x", ids: ["deadbeef"] };
  appendFileSync(join(dir, "claims.jsonl"), `${JSON.stringify(fake)}\n`);
  assert.ok(idx.idInUse("deadbeef"));
});

test("差分検出：手書きの新規・直接編集・消えたエントリ・戻ったエントリを報告し、台帳に記録する", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- A <!-- c:aaaaaaaa -->\n- B <!-- c:bbbbbbbb -->\n- C <!-- c:cccccccc -->\n");
  const idx = openIndex(dir);
  idx.sync();
  // A を編集、B を削除、D を手書きで追加
  writeStoreFile(dir, "MEMORY.md", "- A を直した <!-- c:aaaaaaaa -->\n- C <!-- c:cccccccc -->\n- D 手書き\n");
  const st = idx.sync();
  assert.deepEqual(st.diff.edited, ["aaaaaaaa"]);
  assert.deepEqual(st.diff.missing, ["bbbbbbbb"]);
  assert.equal(st.diff.added.length, 1);
  const kinds = events(dir).map((e) => e.ev);
  assert.ok(kinds.includes("direct_edit") && kinds.includes("missing") && kinds.includes("create"));
  // B が戻る
  writeStoreFile(dir, "MEMORY.md", `${readStoreFile(dir, "MEMORY.md")}- B <!-- c:bbbbbbbb -->\n`);
  assert.deepEqual(idx.sync().diff.restored, ["bbbbbbbb"]);
});

test("古いバッファの保存で ID が付け直された場合は、新規＋消失ではなく付け直しとして記録する", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 同じ本文\n");
  const idx = openIndex(dir);
  idx.sync();
  const oldId = parseEntries("MEMORY.md", readStoreFile(dir, "MEMORY.md"))[0].id!;
  writeStoreFile(dir, "MEMORY.md", "- 同じ本文\n"); // ID の無い古いバッファで保存
  const st = idx.sync();
  assert.equal(st.diff.added.length, 0);
  assert.equal(st.diff.missing.length, 0);
  assert.equal(st.diff.reassigned.length, 1);
  assert.equal(st.diff.reassigned[0][0], oldId);
});

test("台帳の最終行が途中で切れていても、それ以前のイベントは読め、次の追記で壊れた行は孤立する", () => {
  const dir = makeStore();
  note(openIndex(dir), "台帳テスト用のメモ", undefined, NOW);
  appendFileSync(join(dir, "claims.jsonl"), '{"ev":"create","id":"9999');
  const ledger = new Ledger(dir);
  const before = ledger.events().length;
  assert.equal(ledger.skippedLines, 1);
  const idx = openIndex(dir);
  note(idx, "続きのメモ", undefined, NOW);
  const after = new Ledger(dir);
  assert.ok(after.events().length > before, "追記できる");
  assert.equal(after.skippedLines, 1, "壊れた行は1行のまま（新しい行は巻き込まれない）");
  assert.equal(search(idx, "続きのメモ").total, 1);
});

test("index.sqlite を消して再構築しても、台帳の差分は出ない（正本と台帳が一致している）", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 一つ目\n- 二つ目\n");
  let idx = openIndex(dir);
  idx.sync();
  idx.close();
  rmSync(join(dir, "index.sqlite"));
  idx = openIndex(dir);
  const st = idx.sync();
  assert.equal(st.idsAssigned, 0);
  assert.deepEqual(st.diff, { baseline: 0, added: [], edited: [], missing: [], restored: [], reassigned: [] });
});
