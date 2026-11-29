/**
 * Phase 2 受け入れ条件：台帳が来歴を保持すること。
 * note・forget・置換のたびに台帳へ記録され、有効期間フィルタと §16 のフォールバックが台帳ベースで動く。
 * フォールバックの対象は置換で無効になったものだけで、forget したものはどの経路でも返さない（§19 追補8）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInjection } from "../src/inject.ts";
import { Ledger } from "../src/ledger.ts";
import { forget, note } from "../src/ops.ts";
import { formatSearch, get, search } from "../src/search.ts";
import { NOW, TODAY, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

const LATER = new Date(2026, 10, 28, 15, 0);

function setup() {
  const dir = makeStore();
  const idx = openIndex(dir);
  const old = note(idx, "歯医者の予約は金曜日の午前", 6, NOW);
  return { dir, idx, old, ledger: new Ledger(dir) };
}

test("note は台帳に create（出所・本文ハッシュ・有効期間の始まり・importance）を記録する", () => {
  const { old, ledger } = setup();
  const s = ledger.state().get(old.id)!;
  assert.equal(s.source, "note");
  assert.equal(s.path, TODAY);
  assert.match(s.hash, /^[0-9a-f]{16}$/);
  assert.equal(s.valid_from, NOW.toISOString());
  const ev = ledger.events().find((e) => e.ev === "create" && e.id === old.id)!;
  assert.equal(ev.ev === "create" && ev.importance, 6);
});

test("note に path=c:<ID> を付けると置換になり、台帳に supersedes と invalidate が残る", () => {
  const { idx, old, ledger } = setup();
  const neu = note(idx, "歯医者の予約は土曜日の午後に変更", undefined, LATER, `c:${old.id}`);
  assert.equal(neu.supersedes, old.id);
  const s = ledger.state();
  assert.equal(s.get(neu.id)!.supersedes, old.id);
  assert.equal(s.get(old.id)!.invalidated_by, neu.id);
  assert.equal(s.get(old.id)!.invalidated_at, LATER.toISOString());
  assert.throws(() => note(idx, "もう一度置換", undefined, LATER, `c:${old.id}`), /既に c:.* に置き換えられています/);
});

test("検索は有効な記録を優先し、置換された古い記録は返さない", () => {
  const { idx, old } = setup();
  const neu = note(idx, "歯医者の予約は土曜日の午後に変更", undefined, LATER, `c:${old.id}`);
  const r = search(idx, "歯医者");
  assert.deepEqual(r.hits.map((h) => h.id), [neu.id]);
  assert.ok(!r.fallback);
});

test("有効な記録が0件のときだけ、無効化済みを明示つきで返す（§16 のフォールバック）", () => {
  const { idx, old } = setup();
  const neu = note(idx, "歯医者の予約は土曜日の午後に変更", undefined, LATER, `c:${old.id}`);
  for (const q of ["金曜日", "金曜"]) {
    const r = search(idx, q);
    assert.ok(r.fallback, q);
    assert.deepEqual(r.hits.map((h) => h.id), [old.id], q);
    assert.equal(r.hits[0].invalidatedBy, neu.id);
    const text = formatSearch(r);
    assert.match(text, /有効な記録は0件/);
    assert.match(text, new RegExp(`\\[無効化済み → c:${neu.id} に置換\\]`));
  }
  assert.match(get(idx, `c:${old.id}`), new RegExp(`無効化済み: c:${neu.id} に置き換えられた`));
});

test("forget したものは、置換済みであってもフォールバックを含むどの経路でも返さない", () => {
  const { idx, old } = setup();
  note(idx, "歯医者の予約は土曜日の午後に変更", undefined, LATER, `c:${old.id}`);
  forget(idx, `c:${old.id}`, "", LATER);
  const r = search(idx, "金曜日");
  assert.equal(r.total, 0);
  assert.ok(!r.fallback);
  assert.match(get(idx, `c:${old.id}`), /忘却済み/);
});

test("forget は墓標行の追記と台帳の forget を両方残す。台帳だけで忘却が成立する", () => {
  const { dir, idx, old, ledger } = setup();
  forget(idx, `c:${old.id}`, "予約を取り消した", LATER);
  assert.match(readStoreFile(dir, TODAY), new RegExp(`- \\[forget\\] c:${old.id} \\(15:00\\) 予約を取り消した`));
  assert.ok(ledger.state().get(old.id)!.forgotten_at);
  // 墓標行を人間が消しても、台帳の forget で除外は続く
  writeStoreFile(dir, TODAY, readStoreFile(dir, TODAY).replace(/^- \[forget\].*\n/m, ""));
  idx.sync();
  assert.equal(search(idx, "歯医者").total, 0);
  assert.match(get(idx, `c:${old.id}`), /忘却済み/);
});

test("忘却済み・置換済みは注入しない", () => {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", "- 古い方針 <!-- c:aaaaaaaa -->\n- 消す方針 <!-- c:bbbbbbbb -->\n- 残す方針 <!-- c:cccccccc -->\n");
  const idx = openIndex(dir);
  idx.sync();
  note(idx, "新しい方針", undefined, NOW, "c:aaaaaaaa");
  forget(idx, "c:bbbbbbbb", "", NOW);
  const inj = buildInjection(dir, idx.hiddenIds())!;
  assert.match(inj.text, /残す方針/);
  assert.doesNotMatch(inj.text, /古い方針|消す方針/);
});

test("置換の対象が存在しない・忘却済みならエラーで、何も書かない", () => {
  const { dir, idx, old } = setup();
  const before = readStoreFile(dir, TODAY);
  assert.throws(() => note(idx, "x", undefined, NOW, "c:00000000"), /見つかりません/);
  forget(idx, `c:${old.id}`, "", NOW);
  const mid = readStoreFile(dir, TODAY);
  assert.throws(() => note(idx, "x", undefined, NOW, `c:${old.id}`), /忘却済み/);
  assert.equal(readStoreFile(dir, TODAY), mid);
  assert.ok(mid.startsWith(before));
});

test("台帳で create より前に置換・忘却が記録されていても、状態に反映する（順番に依存しない）", () => {
  const dir = makeStore();
  writeStoreFile(dir, "claims.jsonl", JSON.stringify({ ev: "invalidate", ts: "t", id: "aaaaaaaa", invalidated_at: "t", by: "bbbbbbbb" }) + "\n");
  writeStoreFile(dir, TODAY, "# 2026-11-28\n\n- 古い締切は10日 <!-- c:aaaaaaaa -->\n- 新しい締切は15日 <!-- c:bbbbbbbb -->\n");
  const idx = openIndex(dir);
  idx.sync();
  assert.equal(new Ledger(dir).state().get("aaaaaaaa")!.invalidated_by, "bbbbbbbb");
  assert.deepEqual(search(idx, "締切").hits.map((h) => h.id), ["bbbbbbbb"]);
});
