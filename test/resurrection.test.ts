/**
 * §24 追補13 の採用1：削除済みの記憶を夜間蒸留が復活させない。
 * - 候補を台帳の forget・purge と照合し、一致すれば REVIEW.md に出さず、台帳の distill に「削除済みのため除外」を残す
 * - 照合は生成時（提出の受付時）と書き込み時の2回
 * - 判定は根拠 ID・置換対象 ID・本文の完全一致・正規化後一致（埋め込み類似は使わない）
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeForMatch } from "../src/deleted.ts";
import { submitProposalsDetailed } from "../src/distill.ts";
import { Ledger } from "../src/ledger.ts";
import { forget, note } from "../src/ops.ts";
import { executePurge, findPurgeTargets, parsePurgeArgs } from "../src/purge.ts";
import { parseReview } from "../src/review.ts";
import { NOW, makeStore, openIndex, readStoreFile, writeStoreFile } from "./helpers.ts";

const DATE = "2026-11-28";
const MEMORY = "# 長期記憶\n\n- 駐車場は第二駐車場 <!-- c:bbbbbbbb -->\n";
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);

/** 消した記録と、同じ内容を含む生きた記録（フラッシュや言い直しで残る写し）を作る。 */
function setup() {
  const dir = makeStore();
  writeStoreFile(dir, "MEMORY.md", MEMORY);
  const idx = openIndex(dir);
  const gone = note(idx, "主治医は佐藤先生", 6, NOW, undefined, "user_stated");
  const copy = note(idx, "主治医は佐藤先生", 6, later(1), undefined, "user_stated");
  const live = note(idx, "通院は火曜日の午前", 5, later(2), undefined, "user_stated");
  forget(idx, `c:${gone.id}`, "", later(3));
  return { dir, idx, gone, copy, live };
}

function exclusions(dir: string) {
  const ev = new Ledger(dir).events().findLast((e) => e.ev === "distill");
  assert.ok(ev && ev.ev === "distill");
  return ev.excluded ?? [];
}

const reviewBodies = (dir: string) => parseReview(readStoreFile(dir, "REVIEW.md")).map((p) => p.body);

test("正規化：NFKC・小文字化、先頭の時刻と空白・句読点・記号を除く", () => {
  assert.equal(normalizeForMatch("09:30 主治医は、佐藤先生。"), "主治医は佐藤先生");
  assert.equal(normalizeForMatch("ＡＢＣ　ｄｅｆ！"), "abcdef");
  assert.notEqual(normalizeForMatch("主治医は佐藤先生"), normalizeForMatch("主治医は鈴木先生"));
});

test("forget 済みと本文が完全一致する候補は出さず、蒸留ログに「削除済みのため除外」を残す", () => {
  const { dir, idx, gone, copy, live } = setup();
  const r = submitProposalsDetailed(idx, DATE, "m", {
    proposals: [
      { kind: "add", sources: [copy.id], body: "主治医は佐藤先生", category: "fact" },
      { kind: "add", sources: [live.id], body: "通院は火曜日の午前", category: "fact" },
    ],
  });
  assert.equal(r.rids.length, 1);
  assert.deepEqual(reviewBodies(dir), ["通院は火曜日の午前"]);
  assert.deepEqual(exclusions(dir), [{ reason: "削除済みのため除外", stage: "generate", via: "exact", id: gone.id }]);
  assert.doesNotMatch(readStoreFile(dir, "claims.jsonl"), /佐藤/, "台帳に本文は残さない");
});

test("句読点・空白・全角半角の違いは正規化後一致で除外する", () => {
  const { dir, idx, gone, copy } = setup();
  submitProposalsDetailed(idx, DATE, "m", {
    proposals: [{ kind: "add", sources: [copy.id], body: "主治医は、佐藤先生。", category: "fact" }],
  });
  assert.deepEqual(exclusions(dir), [{ reason: "削除済みのため除外", stage: "generate", via: "normalized", id: gone.id }]);
  assert.ok(!existsSync(join(dir, "REVIEW.md")), "出す案が無ければ REVIEW.md も作らない");
});

test("言い換え（正規化しても一致しない）は除外しない：類似判定は完全一致と正規化後一致に限る", () => {
  const { dir, idx, copy } = setup();
  const r = submitProposalsDetailed(idx, DATE, "m", {
    proposals: [{ kind: "add", sources: [copy.id], body: "かかりつけ医は佐藤先生である", category: "fact" }],
  });
  assert.equal(r.rids.length, 1);
  assert.deepEqual(r.excluded, []);
});

test("根拠に forget 済みの ID がある候補、置換対象が forget 済みの候補は除外する。削除の案は対象外", () => {
  const { dir, idx, gone } = setup();
  const m = note(idx, "駐車場は地下に変わった", 5, later(5), undefined, "user_stated");
  forget(idx, "c:bbbbbbbb", "", later(6));
  const r = submitProposalsDetailed(idx, DATE, "m", {
    proposals: [
      { kind: "add", sources: [gone.id], body: "別の言い方の文", category: "fact" },
      { kind: "replace", target: "bbbbbbbb", sources: [m.id], body: "駐車場は地下", category: "fact" },
      { kind: "delete", target: "bbbbbbbb", sources: [], body: "当てはまらなくなった" },
    ],
  });
  assert.deepEqual(
    r.excluded.map((x) => [x.via, x.id]),
    [
      ["source", gone.id],
      ["target", "bbbbbbbb"],
    ],
  );
  assert.deepEqual(parseReview(readStoreFile(dir, "REVIEW.md")).map((p) => p.kind), ["delete"]);
});

test("purge 済みの本文も、台帳に残した正規化後ハッシュで除外する（本文はどこにも残らない）", () => {
  const { dir, idx } = setup();
  const p = note(idx, "暗証のヒントは青い鳥", 3, later(10), undefined, "user_stated");
  const spec = parsePurgeArgs(`c:${p.id}`);
  executePurge(idx, spec, findPurgeTargets(dir, spec), later(11));
  const ev = new Ledger(dir).events().findLast((e) => e.ev === "purge");
  assert.ok(ev && ev.ev === "purge" && ev.norms?.length === 1);
  const src = note(idx, "鳥の話をした", 3, later(12), undefined, "user_stated");
  const r = submitProposalsDetailed(idx, DATE, "m", {
    proposals: [{ kind: "add", sources: [src.id], body: "暗証のヒントは「青い鳥」", category: "fact" }],
  });
  assert.equal(r.rids.length, 0);
  assert.deepEqual(r.excluded.map((x) => [x.reason, x.via]), [["削除済みのため除外", "normalized"]]);
});

test("生成中に forget されたものは、書き込み時の2回目の照合で除外する", () => {
  const { dir, idx, live } = setup();
  const sync = idx.sync.bind(idx);
  let fired = false;
  // 1回目の照合の後、REVIEW.md へ書く前に forget が割り込んだ状況を作る
  idx.sync = (opts) => {
    const r = sync(opts);
    if (!fired) {
      fired = true;
      forget(idx, `c:${live.id}`, "", later(20));
    }
    return r;
  };
  const r = submitProposalsDetailed(idx, DATE, "m", {
    proposals: [{ kind: "add", sources: [live.id], body: "通院は火曜日の午前", category: "fact" }],
  });
  assert.ok(fired);
  assert.equal(r.rids.length, 0);
  assert.deepEqual(exclusions(dir), [{ reason: "削除済みのため除外", stage: "write", via: "source", id: live.id }]);
  const ev = new Ledger(dir).events().findLast((e) => e.ev === "distill");
  assert.ok(ev && ev.ev === "distill" && ev.status === "empty");
});
