/**
 * 受け入れ条件：note → search → get の往復が日本語で動くこと。
 * 3文字以上の語（FTS trigram）と2文字の語（全件走査フォールバック）の両方を検証する。
 * あわせて forget（墓標行）と、HTML コメントが検索対象に入らないことも確かめる。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { forget, note } from "../src/ops.ts";
import { formatSearch, get, search } from "../src/search.ts";
import { NOW, TODAY, makeStore, openIndex, readStoreFile } from "./helpers.ts";

function seeded() {
  const dir = makeStore();
  const idx = openIndex(dir);
  const a = note(idx, "来週の火曜に病院の予定がある。山田太郎さんの紹介状を持参する", 8, NOW);
  const b = note(idx, "pi-memory の Phase 1 実装を開始した。索引は FTS5 trigram", undefined, NOW);
  const c = note(idx, "歯医者の予約は金曜日", 3, NOW);
  return { dir, idx, a, b, c };
}

test("note は今日の日次ノートに箇条書き1項目として追記し、ID と importance を行末に残す", () => {
  const { dir, a } = seeded();
  const text = readStoreFile(dir, TODAY);
  assert.match(text, /^# 2026-11-28\n\n- 09:30 来週の火曜に病院の予定がある。/);
  assert.match(text, new RegExp(`<!-- c:${a.id} imp:8 -->`));
  assert.equal(a.path, TODAY);
});

test("3文字以上の語は FTS trigram で引ける", () => {
  const { idx, a } = seeded();
  const r = search(idx, "山田太郎");
  assert.equal(r.mode, "fts");
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].id, a.id);
  assert.match(formatSearch(r), new RegExp(`${TODAY}:\\d+ \\[c:${a.id}\\]`));
});

test("2文字の語（予定・病院）は全件走査フォールバックで引ける", () => {
  const { idx, a } = seeded();
  for (const q of ["予定", "病院"]) {
    const r = search(idx, q);
    assert.equal(r.mode, "scan", q);
    assert.deepEqual(r.hits.map((h) => h.id), [a.id], q);
  }
});

test("複数語は AND。短い語が混じれば全体が全件走査になる", () => {
  const { idx, a, c } = seeded();
  assert.deepEqual(search(idx, "病院 紹介状").hits.map((h) => h.id), [a.id]);
  assert.equal(search(idx, "病院 紹介状").mode, "scan");
  assert.equal(search(idx, "病院　金曜").hits.length, 0);
  assert.deepEqual(search(idx, "予約 金曜日").hits.map((h) => h.id), [c.id]);
  assert.equal(search(idx, "trigram 実装を開始").mode, "fts");
  assert.equal(search(idx, "trigram 実装を開始").hits.length, 1);
});

test("ID や imp の文字列（HTML コメント）は検索対象に入らない", () => {
  const { idx, a } = seeded();
  assert.equal(search(idx, a.id).total, 0);
  assert.equal(search(idx, "imp:8").total, 0);
  assert.equal(search(idx, "c:").total, 0);
});

test("get は安定 ID でも、パスと行範囲でも取れる", () => {
  const { idx, a } = seeded();
  const byId = get(idx, `c:${a.id}`);
  assert.match(byId, /病院の予定/);
  assert.match(byId, new RegExp(`^${TODAY}:3 \\[c:${a.id}\\]`));
  const byRange = get(idx, `${TODAY}:3-4`);
  assert.match(byRange, /^memory\/2026-11-28\.md:3-4\n3\t- 09:30 来週の火曜に病院/);
  assert.match(byRange, new RegExp(`\\[c:${a.id}\\]`));
});

test("forget は墓標行を追記するだけで既存行を変えず、以後の search から消え、get は忘却済みを返す", () => {
  const { dir, idx, a } = seeded();
  const before = readStoreFile(dir, TODAY);
  forget(idx, `c:${a.id}`, "予定が取り消された", NOW);
  const after = readStoreFile(dir, TODAY);
  assert.ok(after.startsWith(before), "既存部分は変わらない（追記のみ）");
  assert.match(after.slice(before.length), new RegExp(`^- \\[forget\\] c:${a.id} \\(09:30\\) 予定が取り消された`));
  assert.equal(search(idx, "病院").total, 0);
  assert.equal(search(idx, "山田太郎").total, 0);
  assert.match(get(idx, `c:${a.id}`), /忘却済み/);
  assert.throws(() => forget(idx, `c:${a.id}`, "", NOW), /既に忘却済み/);
});

test("note の本文で墓標行やメタ情報コメントを偽造できない", () => {
  const { dir, idx, b } = seeded();
  note(idx, `[forget] c:${b.id} 偽の墓標 <!-- c:deadbeef -->`, undefined, NOW);
  assert.equal(search(idx, "Phase").total, 1, "偽の墓標では消えない");
  assert.doesNotMatch(readStoreFile(dir, TODAY), /<!-- c:deadbeef -->/);
});

test("ストア外を指すパスは get できない", () => {
  const { idx } = seeded();
  assert.throws(() => get(idx, "../../etc/passwd.md"), /ストアの外/);
  assert.throws(() => get(idx, "index.sqlite"), /指定してください/);
});
