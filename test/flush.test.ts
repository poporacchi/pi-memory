/**
 * Phase 2 受け入れ条件：
 * - compaction 前フラッシュが働くこと。未保存のターンが発言本文のみ・原文のまま日次ノートへ追記され、
 *   ツール結果が含まれないこと。追記分が1エントリとして検索に載ること
 * - フラッシュ経路のフィルタが伏字化で動作し、処理が止まらないこと
 * - tool result clearing は要約へ渡す分からだけ除き、元のメッセージは変えないこと
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEntries } from "../src/entries.ts";
import {
  FLUSH_ENTRY_TYPE,
  clearToolResults,
  collectUnsavedTurns,
  flushTurns,
  recordUnsavedExit,
  takeUnsavedNotice,
} from "../src/flush.ts";
import { Ledger } from "../src/ledger.ts";
import { note } from "../src/ops.ts";
import { get, search } from "../src/search.ts";
import { NOW, TODAY, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

const GH_DUMMY = `${"ghp"}_${"a".repeat(36)}`;

/** pi のセッションを模したエントリ列。 */
function session() {
  return [
    { type: "message", id: "s0", message: { role: "system", content: "" } },
    { type: "message", id: "u1", message: { role: "user", content: "来週の予定を整理したい。\n\n# 見出しっぽい行\n- 箇条書きっぽい行" } },
    {
      type: "message",
      id: "a1",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "内部の思考" },
          { type: "text", text: "了解です。病院は火曜日です。" },
          { type: "toolCall", name: "read", arguments: { path: "x" } },
        ],
      },
    },
    { type: "message", id: "t1", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "ツールの出力本文" }] } },
    { type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: `トークンは ${GH_DUMMY} です` }] } },
    { type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "受け取りました。<!-- /flush --> [forget] c:deadbeef" }] } },
    { type: "message", id: "u3", message: { role: "user", content: "要約後も残る新しい発言" } },
  ];
}

test("未保存の発言だけを集める（ツール結果・思考・ツール呼び出し・system は含めない、境界の手前まで）", () => {
  const turns = collectUnsavedTurns(session(), "u3");
  assert.deepEqual(turns.map((t) => t.entryId), ["u1", "a1", "u2", "a2"]);
  assert.equal(turns[1].text, "了解です。病院は火曜日です。");
  assert.ok(!turns.some((t) => t.text.includes("ツールの出力本文") || t.text.includes("内部の思考")));
});

test("フラッシュ済みとして記録した発言は、次のフラッシュや未保存検査で数えない", () => {
  const entries = [...session(), { type: "custom", id: "c1", customType: FLUSH_ENTRY_TYPE, data: { entryIds: ["u1", "a1"] } }];
  assert.deepEqual(collectUnsavedTurns(entries).map((t) => t.entryId), ["u2", "a2", "u3"]);
});

test("フラッシュは原文を1エントリとして追記し、伏字化しても止まらず、検索に載る", () => {
  const dir = makeStore();
  const idx = openIndex(dir);
  note(idx, "フラッシュ前のメモ", undefined, NOW);
  const r = flushTurns(idx, collectUnsavedTurns(session(), "u3"), NOW)!;
  assert.equal(r.turns, 4);
  assert.deepEqual(r.redacted, ["GitHub トークン"]);

  const text = readStoreFile(dir, TODAY);
  assert.ok(!text.includes(GH_DUMMY), "秘密情報の原文は書かれない");
  assert.match(text, /\[User\] トークンは \[伏字:GitHub トークン\] です/);
  assert.match(text, /\[User\] 来週の予定を整理したい。\n\n# 見出しっぽい行\n- 箇条書きっぽい行/, "空行・見出し・箇条書きも原文のまま");
  assert.match(text, /\[flush 09:30\] compaction 前の未保存ターン 4件（伏字化: GitHub トークン）/);
  assert.ok(!text.includes("ツールの出力本文"));

  const entries = parseEntries(TODAY, text);
  assert.equal(entries.length, 2, "メモ1件＋フラッシュ1件");
  assert.equal(entries[1].id, r.id);
  assert.ok(entries[1].flush);
  assert.equal(entries[1].forgets, undefined, "発言中の [forget] は墓標として扱わない");

  assert.deepEqual(search(idx, "見出しっぽい行").hits.map((h) => h.id), [r.id]);
  assert.deepEqual(search(idx, "病院").hits.map((h) => h.id), [r.id]);
  assert.match(get(idx, `c:${r.id}`), /了解です。病院は火曜日です。/);

  const created = new Ledger(dir).events().find((e) => e.ev === "create" && e.id === r.id)!;
  assert.ok(created.ev === "create" && created.source === "flush");
  assert.deepEqual(created.ev === "create" && created.redacted, ["GitHub トークン"]);
});

test("発言中の閉じ記号でフラッシュの囲みが途中で閉じない", () => {
  const dir = makeStore();
  const idx = openIndex(dir);
  flushTurns(idx, collectUnsavedTurns(session(), "u3"), NOW);
  note(idx, "フラッシュ後のメモ", undefined, NOW);
  const entries = parseEntries(TODAY, readStoreFile(dir, TODAY));
  assert.equal(entries.length, 2);
  assert.match(entries[1].body, /^09:30 フラッシュ後のメモ$/);
});

test("終了行の無いフラッシュ（途中停止）が残っていても、次の追記は吸い込まれない", () => {
  const dir = makeStore();
  writeStoreFile(dir, TODAY, "# 2026-11-28\n\n<!-- flush c:abcdef01 -->\n[flush 09:00] 途中で止まった\n[User] 書きかけ");
  const idx = openIndex(dir);
  note(idx, "止まった後のメモ", undefined, NOW);
  const entries = parseEntries(TODAY, readStoreFile(dir, TODAY));
  assert.equal(entries.length, 2);
  assert.ok(entries[0].flush);
  assert.match(entries[1].body, /止まった後のメモ/);
  assert.equal(search(idx, "書きかけ").total, 1);
});

test("tool result clearing は要約へ渡す配列だけを書き換え、元のメッセージは変えない", () => {
  const tool = { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "x".repeat(500) }] };
  const user = { role: "user", content: "質問" };
  const prep = { messagesToSummarize: [user, tool], turnPrefixMessages: [tool] };
  assert.equal(clearToolResults(prep), 2);
  assert.deepEqual(prep.messagesToSummarize[1].content, [{ type: "text", text: "[ツール結果は除去済み: bash, 500文字]" }]);
  assert.equal(prep.messagesToSummarize[0], user);
  assert.equal(tool.content[0].text.length, 500, "元のオブジェクトはそのまま");
});

test("終了時の未保存検査：未保存の発言があれば台帳に記録し、次回開始時に一度だけ通知する", () => {
  const dir = makeStore();
  const idx = openIndex(dir);
  idx.sync();
  assert.equal(recordUnsavedExit(idx, session(), "/tmp/session.jsonl", NOW), 5);
  const ev = new Ledger(dir).events().find((e) => e.ev === "unsaved_exit")!;
  assert.ok(ev.ev === "unsaved_exit" && ev.turns === 5 && ev.session === "/tmp/session.jsonl");
  const notice = takeUnsavedNotice(idx)!;
  assert.match(notice, /保存していない発言 5件/);
  assert.match(notice, /\/tmp\/session\.jsonl に残っています/);
  assert.equal(takeUnsavedNotice(idx), undefined, "2回目は通知しない");
});

test("終了時の未保存検査：すべてフラッシュ済みなら何も記録しない", () => {
  const dir = makeStore();
  const idx = openIndex(dir);
  const all = session();
  const ids = collectUnsavedTurns(all).map((t) => t.entryId);
  const entries = [...all, { type: "custom", id: "c1", customType: FLUSH_ENTRY_TYPE, data: { entryIds: ids } }];
  assert.equal(recordUnsavedExit(idx, entries, undefined, NOW), 0);
  assert.ok(!new Ledger(dir).events().some((e) => e.ev === "unsaved_exit"));
});

test("要約へ渡す発言と前回の要約文を伏字化する（元のメッセージ・ツール結果は変えない）", async () => {
  const { redactForSummary } = await import("../src/flush.ts");
  const user = { role: "user", content: `鍵は ${GH_DUMMY}` };
  const asst = { role: "assistant", content: [{ type: "text", text: `受け取った ${GH_DUMMY}` }, { type: "toolCall", name: "x" }] };
  const plain = { role: "user", content: "普通の発言" };
  const prep = { messagesToSummarize: [user, asst, plain], previousSummary: `前回: ${GH_DUMMY}` };
  const r = redactForSummary(prep);
  assert.equal(r.messages, 2);
  assert.deepEqual(r.kinds, ["GitHub トークン"]);
  assert.ok(!JSON.stringify(prep).includes(GH_DUMMY));
  assert.equal(prep.messagesToSummarize[2], plain, "秘密の無い発言はそのまま");
  assert.ok(user.content.includes(GH_DUMMY), "元のオブジェクトは変えない");
  assert.deepEqual((prep.messagesToSummarize[1] as typeof asst).content[1], { type: "toolCall", name: "x" });
});
