/** settings.json の読み込み（既定値、部分的な上書き、環境変数の優先、壊れたファイル）。 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, loadSettings } from "../src/settings.ts";
import { makeStore, writeStoreFile } from "./helpers.ts";

test("ファイルが無ければ既定値（3要素スコアはオフ、要約の伏字化はオン、任意オプションはオフ）", () => {
  const s = loadSettings(makeStore(), {});
  assert.deepEqual(s, DEFAULT_SETTINGS);
  assert.equal(s.scoring.enabled, false);
  assert.equal(s.compaction.redactSummary, true);
  assert.equal(s.compaction.saveTurn, false);
  assert.equal(s.autoRecall.enabled, false);
});

test("項目ごとに上書きし、未知の項目は無視する。URL は環境変数が優先", () => {
  const dir = makeStore();
  writeStoreFile(dir, "settings.json", JSON.stringify({ scoring: { enabled: true, beta: 0.5 }, embedding: { url: "http://file" }, unknown: 1 }));
  const s = loadSettings(dir, { PI_MEMORY_EMBED_URL: "http://env" });
  assert.equal(s.scoring.enabled, true);
  assert.equal(s.scoring.beta, 0.5);
  assert.equal(s.scoring.alpha, 1);
  assert.equal(s.embedding.url, "http://env");
  assert.ok(!("unknown" in s));
  assert.equal(DEFAULT_SETTINGS.scoring.enabled, false, "既定値は書き換わらない");
});

test("壊れた settings.json でも既定値で動く", () => {
  const dir = makeStore();
  writeStoreFile(dir, "settings.json", "{ 壊れている");
  assert.equal(loadSettings(dir, {}).scoring.enabled, false);
});
