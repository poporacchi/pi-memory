/**
 * Phase 2 受け入れ条件：purge が働くこと。
 * 指定エントリがストア内の全コピーから消え、索引を再構築しても検索に戻らないこと。台帳に purge のイベントが残ること。
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger } from "../src/ledger.ts";
import { note } from "../src/ops.ts";
import { describeTargets, executePurge, findPurgeTargets, parsePurgeArgs } from "../src/purge.ts";
import { search } from "../src/search.ts";
import { NOW, TODAY, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

const WORD = "合言葉はほげふが";

function seeded() {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", `# 長期記憶\n\n- 残す項目\n- ${WORD} を覚えておく\n`);
  writeStoreFile(dir, "people/yamada.md", `# 山田\n\n連絡先メモ\n\n## 雑談\n\n${WORD} と言っていた\n`);
  writeStoreFile(dir, "REVIEW.md", `# 昇格候補\n\n- 追加: ${WORD}\n- 追加: 無関係な候補\n`);
  const idx = openIndex(dir);
  idx.sync();
  const n = note(idx, `会議で ${WORD} が話題になった`, undefined, NOW);
  const keep = note(idx, "残すべき日次メモ", undefined, NOW);
  return { dir, idx, n, keep };
}

test("引数の解釈：ID 指定と文字列指定。短すぎる文字列は拒否する", () => {
  assert.deepEqual(parsePurgeArgs("c:abcd1234"), { mode: "id", id: "abcd1234" });
  assert.deepEqual(parsePurgeArgs(`text 「${WORD}」`), { mode: "text", text: WORD });
  assert.throws(() => parsePurgeArgs("text ab"), /3 文字以上/);
  assert.throws(() => parsePurgeArgs("全部"), /使い方/);
});

test("文字列指定：ストア内の全コピー（MEMORY・日次ノート・people・REVIEW）から消え、索引のファイルにも残らない", () => {
  const { dir, idx, keep } = seeded();
  const spec = parsePurgeArgs(`text ${WORD}`);
  const targets = findPurgeTargets(dir, spec);
  assert.deepEqual([...new Set(targets.map((t) => t.path))].sort(), ["MEMORY.md", "REVIEW.md", TODAY, "people/yamada.md"]);
  assert.ok(!describeTargets(targets).includes(WORD), "確認の一覧に値そのものは出さない");

  const r = executePurge(idx, spec, targets, NOW);
  assert.equal(r.removed, 4);
  for (const f of ["MEMORY.md", "REVIEW.md", TODAY, "people/yamada.md"]) {
    assert.ok(!readStoreFile(dir, f).includes(WORD), f);
  }
  assert.match(readStoreFile(dir, "MEMORY.md"), /残す項目/);
  assert.match(readStoreFile(dir, "REVIEW.md"), /無関係な候補/);
  assert.match(readStoreFile(dir, "people/yamada.md"), /連絡先メモ/);
  assert.equal(search(idx, "ほげふが").total, 0);
  assert.deepEqual(search(idx, "残すべき").hits.map((h) => h.id), [keep.id]);
  assert.ok(!readFileSync(join(dir, "index.sqlite")).includes(Buffer.from("ほげふが")), "索引のファイルにも残らない");
  assert.ok(!readFileSync(join(dir, "claims.jsonl"), "utf8").includes("ほげふが"), "台帳にも平文は無い");
  assert.match(r.report, /範囲外: pi のセッションファイル/);
});

test("ID 指定：そのエントリだけを消し、台帳に purge を残し、索引を消して作り直しても戻らない", () => {
  const { dir, idx, n } = seeded();
  const spec = parsePurgeArgs(`c:${n.id}`);
  const targets = findPurgeTargets(dir, spec);
  assert.equal(targets.length, 1);
  executePurge(idx, spec, targets, NOW);
  assert.ok(!readStoreFile(dir, TODAY).includes(n.id));
  assert.match(readStoreFile(dir, "MEMORY.md"), new RegExp(WORD), "他のコピーは ID 指定では消えない");

  const ev = new Ledger(dir).events().find((e) => e.ev === "purge")!;
  assert.ok(ev.ev === "purge" && ev.ids.includes(n.id) && ev.hashes.length === 1);
  assert.ok(new Ledger(dir).state().get(n.id)!.purged);

  idx.close();
  rmSync(join(dir, "index.sqlite"));
  const again = openIndex(dir);
  const st = again.sync();
  assert.deepEqual(st.diff.missing, [], "purge したものは消失として報告しない");
  assert.ok(!search(again, "話題になった").hits.some((h) => h.id === n.id));
  assert.ok(again.idInUse(n.id), "purge した ID も再利用しない");
});

test("確認した後に正本が変わっていたら、何も消さずに中止する", () => {
  const { dir, idx } = seeded();
  const spec = parsePurgeArgs(`text ${WORD}`);
  const targets = findPurgeTargets(dir, spec);
  writeStoreFile(dir, "MEMORY.md", `${readStoreFile(dir, "MEMORY.md")}- もう一つ ${WORD}\n`);
  const before = readStoreFile(dir, "MEMORY.md");
  assert.throws(() => executePurge(idx, spec, targets, NOW), /中止しました/);
  assert.equal(readStoreFile(dir, "MEMORY.md"), before);
  assert.ok(!new Ledger(dir).events().some((e) => e.ev === "purge"));
});

test("置換方式：該当文字列だけを [purged] にし、それ以外は残す。差分検出に余計な報告を出さず、索引にも残らない", () => {
  const { dir, idx, n } = seeded();
  const spec = parsePurgeArgs(`text ${WORD}`);
  const targets = findPurgeTargets(dir, spec);
  const r = executePurge(idx, spec, targets, NOW, undefined, "replace");
  assert.match(r.report, /\[purged\] に置き換えました/);
  const daily = readStoreFile(dir, TODAY);
  assert.ok(!daily.includes(WORD));
  assert.match(daily, new RegExp(`会議で \\[purged\\] が話題になった <!-- c:${n.id} -->`), "エントリと ID は残る");
  assert.match(readStoreFile(dir, "MEMORY.md"), /- \[purged\] を覚えておく/);
  assert.match(readStoreFile(dir, "people/yamada.md"), /\[purged\] と言っていた/);
  assert.match(readStoreFile(dir, "REVIEW.md"), /- 追加: \[purged\]\n- 追加: 無関係な候補/);
  assert.deepEqual(search(idx, "話題になった").hits.map((h) => h.id), [n.id], "エントリは検索に残る");
  assert.equal(search(idx, "ほげふが").total, 0);
  assert.ok(!readFileSync(join(dir, "index.sqlite")).includes(Buffer.from("ほげふが")));
  const st = idx.sync({ full: true });
  assert.deepEqual([st.diff.edited, st.diff.missing], [[], []], "置換は直接編集・消失として報告しない");
  const ev = new Ledger(dir).events().find((e) => e.ev === "purge")!;
  assert.ok(ev.ev === "purge" && ev.method === "replace");
  assert.ok(!new Ledger(dir).state().get(n.id)!.purged, "置換ではエントリは purge 済みにならない");
});

test("置換方式は ID 指定では使えない", () => {
  const { dir, idx, n } = seeded();
  const spec = parsePurgeArgs(`c:${n.id}`);
  assert.throws(() => executePurge(idx, spec, findPurgeTargets(dir, spec), NOW, undefined, "replace"), /文字列指定/);
});
