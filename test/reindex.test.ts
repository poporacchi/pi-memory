/**
 * 受け入れ条件：
 * - index.sqlite を削除して再構築しても、正本の内容がそのまま検索に戻ること
 * - ID の書き戻しがロックの下で行われ、再構築と人間の編集が重なっても本文が失われないこと
 *   （ID は再構築で採番し直されて回復する。追補への回答5の読み替え）
 * - 途中で止めても、正本（Markdown）が壊れないこと
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseEntries } from "../src/entries.ts";
import { note } from "../src/ops.ts";
import { search } from "../src/search.ts";
import {
  ConflictError,
  LOCK_FILENAME,
  atomicReplace,
  sha256,
  withLock,
} from "../src/store.ts";
import { NOW, TODAY, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

const MEMORY_MD = `# 長期記憶

- 利用者は日本語で応答されることを好む
- 夜間バッチは Ubuntu 機で動かす
  （推論用マシンは推論専用）

## 人間が書いた段落

この段落も1エントリとして扱う。
`;

const PERSON_MD = `# 山田太郎

紹介元の内科医。

## 連絡

木曜午後は外来。
`;

function idsOf(dir: string, rel: string): string[] {
  return parseEntries(rel, readStoreFile(dir, rel)).map((e) => e.id ?? "");
}

test("再構築で人間が書いたエントリに ID を付けて書き戻し、本文は変えない", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", MEMORY_MD);
  writeStoreFile(dir, "people/yamada.md", PERSON_MD);
  const idx = openIndex(dir);
  const st = idx.sync();
  assert.equal(st.idsAssigned, 3 + 2);
  const memory = readStoreFile(dir, "MEMORY.md");
  assert.equal(memory.replace(/ <!-- c:[0-9a-f]{8} -->/g, ""), MEMORY_MD, "コメント以外は元のまま");
  assert.match(readStoreFile(dir, "people/yamada.md"), /^# 山田太郎 <!-- c:[0-9a-f]{8} -->\n/);
  assert.ok(idsOf(dir, "MEMORY.md").every((id) => /^[0-9a-f]{8}$/.test(id)));
  assert.equal(idx.sync().idsAssigned, 0, "2回目は何も書き換えない");
});

test("index.sqlite を削除して再構築しても、同じ内容・同じ ID で検索に戻る", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", MEMORY_MD);
  let idx = openIndex(dir);
  note(idx, "病院の予定を来週に入れた", 5, NOW);
  idx.sync();
  const queries = ["予定", "病院", "Ubuntu 機", "日本語で応答", "推論専用"];
  const before = queries.map((q) => search(idx, q).hits.map((h) => `${h.path}:${h.start}:${h.id}`));
  const fileBefore = readStoreFile(dir, "MEMORY.md");
  idx.close();

  rmSync(join(dir, "index.sqlite"));
  idx = openIndex(dir);
  const st = idx.sync();
  assert.equal(st.idsAssigned, 0, "ID は正本にあるので採番し直さない");
  const after = queries.map((q) => search(idx, q).hits.map((h) => `${h.path}:${h.start}:${h.id}`));
  assert.deepEqual(after, before);
  assert.ok(after.every((hits) => hits.length > 0));
  assert.equal(readStoreFile(dir, "MEMORY.md"), fileBefore);
});

test("/memory reindex 相当（full）は mtime で拾えない編集も取り込む", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 古い内容です\n");
  const idx = openIndex(dir);
  idx.sync();
  // mtime を整数秒の固定値にそろえて索引に記録させる（utimes はミリ秒未満の端数を保てないため）
  const abs = join(dir, "MEMORY.md");
  const fixed = new Date(2026, 10, 28, 9, 0, 0);
  utimesSync(abs, fixed, fixed);
  idx.sync();
  // 同じサイズ・同じ mtime のまま中身だけ替える（mtime 差分では拾えない編集）
  const old = readStoreFile(dir, "MEMORY.md");
  writeFileSync(abs, old.replace("古い内容です", "新しい内容だ"));
  utimesSync(abs, fixed, fixed);
  assert.equal(statSync(abs).size, Buffer.byteLength(old));
  idx.sync();
  assert.equal(search(idx, "新しい内容").total, 0, "差分同期では拾えない");
  idx.sync({ full: true });
  assert.equal(search(idx, "新しい内容").total, 1);
  assert.equal(search(idx, "古い内容").total, 0);
});

test("人間の編集（追記・修正）と再構築が交互に起きても、両方の本文が残る", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", MEMORY_MD);
  const idx = openIndex(dir);
  idx.sync();
  const withIds = readStoreFile(dir, "MEMORY.md");
  // 人間が ID 付きの版を開いて追記・修正
  writeStoreFile(dir, "MEMORY.md", `${withIds.replace("好む", "強く好む")}- 新しく足した項目\n`);
  idx.sync();
  const text = readStoreFile(dir, "MEMORY.md");
  assert.match(text, /強く好む <!-- c:/);
  assert.match(text, /- 新しく足した項目 <!-- c:[0-9a-f]{8} -->/);
  assert.equal(search(idx, "新しく足した").total, 1);
});

test("古いバッファのエディタが書き戻し後に上書きしても、本文は失われず ID は次の再構築で回復する", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", MEMORY_MD);
  const staleBuffer = `${MEMORY_MD}- エディタで足した行\n`; // ID 書き戻し前の内容を開いていたエディタ
  const idx = openIndex(dir);
  idx.sync(); // ここで ID が書き戻される
  writeStoreFile(dir, "MEMORY.md", staleBuffer); // エディタが古いバッファで保存
  const st = idx.sync();
  assert.equal(st.idsAssigned, 4, "ID は採番し直されて回復する");
  const text = readStoreFile(dir, "MEMORY.md");
  assert.equal(text.replace(/ <!-- c:[0-9a-f]{8} -->/g, ""), staleBuffer, "人間の本文はすべて残る");
  assert.equal(search(idx, "エディタで足した").total, 1);
});

test("書き戻しの直前に正本が変わっていれば rename せず ConflictError（変更を上書きしない）", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 元の行\n");
  const abs = join(dir, "MEMORY.md");
  const hashAtRead = sha256("- 元の行\n");
  writeStoreFile(dir, "MEMORY.md", "- 元の行\n- 人間が直前に足した行\n");
  assert.throws(() => atomicReplace(abs, "- 元の行 <!-- c:00000000 -->\n", hashAtRead), ConflictError);
  assert.equal(readStoreFile(dir, "MEMORY.md"), "- 元の行\n- 人間が直前に足した行\n");
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes("pi-tmp")), [], "一時ファイルは残らない");
});

test("ID が重複していたら（行のコピーなど）後のほうだけ付け替える", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- A <!-- c:aaaaaaaa -->\n- Aのコピー <!-- c:aaaaaaaa -->\n");
  writeStoreFile(dir, TODAY, "# 2026-11-28\n\n- 別ファイルにも同じID <!-- c:aaaaaaaa imp:4 -->\n");
  const idx = openIndex(dir);
  idx.sync();
  const all = [...idsOf(dir, "MEMORY.md"), ...idsOf(dir, TODAY)];
  assert.equal(new Set(all).size, 3, "すべて一意になる");
  assert.ok(all.includes("aaaaaaaa"));
  assert.match(readStoreFile(dir, TODAY), /imp:4 -->/, "importance は保たれる");
});

test("忘却済みのエントリを人間が消した後も、墓標が指す ID は使用済みのまま（新しいエントリに付け直されない）", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 消える項目 <!-- c:aaaaaaaa -->\n");
  writeStoreFile(dir, TODAY, "# 2026-11-28\n\n- [forget] c:aaaaaaaa (09:00) <!-- c:bbbbbbbb -->\n");
  const idx = openIndex(dir);
  idx.sync();
  // 人間が忘却済みの行を消し、同じ ID を書いた新しい行を足した（コピペなど）
  writeStoreFile(dir, "MEMORY.md", "- 新しい項目 <!-- c:aaaaaaaa -->\n");
  idx.sync();
  assert.ok(idx.idInUse("aaaaaaaa"));
  const [entry] = parseEntries("MEMORY.md", readStoreFile(dir, "MEMORY.md"));
  assert.notEqual(entry.id, "aaaaaaaa", "墓標が指す ID は付け替えられる");
  assert.equal(search(idx, "新しい項目").total, 1, "新しいエントリは古い墓標に巻き込まれない");
});

test("ロックを他のプロセスが持っている間は待ち、解放後に書き込む", async () => {
  const dir = makeStore();
  const holder = spawn(
    process.execPath,
    [
      "--no-warnings",
      "--input-type=module",
      "-e",
      `import { withLock } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).pathname)};
       withLock(${JSON.stringify(dir)}, () => { process.stdout.write("locked\\n"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600); });`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise<void>((resolve) => holder.stdout!.once("data", () => resolve()));
  assert.ok(existsSync(join(dir, LOCK_FILENAME)));
  const t0 = Date.now();
  const idx = openIndex(dir);
  note(idx, "ロック解放後に書かれるはずのメモ", undefined, NOW);
  assert.ok(Date.now() - t0 >= 300, "ロック解放まで待った");
  await new Promise((resolve) => holder.on("exit", resolve));
  assert.match(readStoreFile(dir, TODAY), /ロック解放後に書かれるはずのメモ/);
  assert.ok(!existsSync(join(dir, LOCK_FILENAME)));
});

test("途中停止の残骸（死んだプロセスのロック・一時ファイル）があっても正本は壊れず、掃除される", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 正本の行\n");
  // rename 前に止まった書き戻しの一時ファイルと、終了済みプロセスのロック
  writeFileSync(join(dir, ".MEMORY.md.pi-tmp-999999"), "- 書きかけ");
  writeFileSync(join(dir, LOCK_FILENAME), JSON.stringify({ pid: 999999, since: "x" }));
  const idx = openIndex(dir);
  idx.sync();
  assert.match(readStoreFile(dir, "MEMORY.md"), /^- 正本の行 <!-- c:[0-9a-f]{8} -->\n$/);
  assert.ok(!existsSync(join(dir, ".MEMORY.md.pi-tmp-999999")));
  assert.ok(!existsSync(join(dir, LOCK_FILENAME)));
});

test("改行で終わっていない日次ノートにも、既存行を壊さず追記する", () => {
  const dir = makeStore();
  writeStoreFile(dir, TODAY, "# 2026-11-28\n\n- 人間が改行なしで終えた行");
  const idx = openIndex(dir);
  note(idx, "追記されたメモ", undefined, NOW);
  const lines = readStoreFile(dir, TODAY).split("\n");
  assert.match(lines[2], /^- 人間が改行なしで終えた行 <!-- c:[0-9a-f]{8} -->$/);
  assert.match(lines[3], /^- 09:30 追記されたメモ <!-- c:/);
});

test("ロックが取れなければ待ち時間の上限で例外になり、何も書かない", () => {
  const dir = makeStore();
  writeFileSync(join(dir, LOCK_FILENAME), JSON.stringify({ pid: process.pid, since: "x" }));
  assert.throws(() => withLock(dir, () => assert.fail("実行されないはず"), 200), /ロックを/);
  rmSync(join(dir, LOCK_FILENAME));
});
