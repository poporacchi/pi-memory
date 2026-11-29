/**
 * Phase 2（任意要素）：再ランクのクライアント。
 * オンとオフで検索結果の順位が変わること、オフでは Phase 1 と同一の結果になること。
 * 実サーバーの常駐は受け入れ範囲外のため、テストではローカルの偽サーバーで応答を返す。
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { note } from "../src/ops.ts";
import {
  parseRerankResponse,
  rerankConfigFromEnv,
  searchWithRerank,
  type RerankConfig,
} from "../src/rerank.ts";
import { formatSearch, search } from "../src/search.ts";
import { NOW, makeStore, openIndex } from "./helpers.ts";

/** 「再ランク優先」という語を含む文書ほど高いスコアを返す偽サーバー。 */
async function fakeServer(handler?: (body: { query: string; documents: string[] }) => unknown): Promise<{ url: string; server: Server; calls: number[] }> {
  const calls: number[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw);
      calls.push(body.documents.length);
      const out = handler
        ? handler(body)
        : { results: body.documents.map((d: string, index: number) => ({ index, relevance_score: d.includes("再ランク優先") ? 1 : 0 })) };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/v1/rerank`, server, calls };
}

function seeded() {
  const dir = makeStore();
  const idx = openIndex(dir);
  const ids = [
    note(idx, "病院の予定：紹介状を持参", undefined, NOW).id,
    note(idx, "病院の予定：会計は現金", undefined, NOW).id,
    note(idx, "病院の予定：再ランク優先で上に来るべき", undefined, NOW).id,
  ];
  return { idx, ids };
}

test("PI_MEMORY_RERANK_URL が未設定ならオフ", () => {
  assert.equal(rerankConfigFromEnv({}), undefined);
  assert.equal(rerankConfigFromEnv({ PI_MEMORY_RERANK_URL: "http://x/v1/rerank" })!.candidates, 20);
});

test("オフでは search() と完全に同一の結果（Phase 1 と同一）", async () => {
  const { idx } = seeded();
  for (const q of ["病院", "病院の予定", "紹介状"]) {
    assert.deepEqual(await searchWithRerank(idx, q, undefined), search(idx, q), q);
  }
});

test("オンでは順位が変わる。オフとオンで先頭が入れ替わる", async () => {
  const { idx, ids } = seeded();
  const { url, server, calls } = await fakeServer();
  try {
    const cfg: RerankConfig = { url, candidates: 20, timeoutMs: 5_000 };
    const off = await searchWithRerank(idx, "病院の予定", undefined);
    const on = await searchWithRerank(idx, "病院の予定", cfg);
    assert.equal(on.reranked, true);
    assert.equal(on.hits[0].id, ids[2]);
    assert.notEqual(off.hits[0].id, on.hits[0].id);
    assert.deepEqual(on.hits.map((h) => h.id).sort(), off.hits.map((h) => h.id).sort(), "同じ候補の並べ替え");
    assert.deepEqual(calls, [3]);
    assert.match(formatSearch(on), /＋再ランク/);
  } finally {
    server.close();
  }
});

test("TEI 形式（配列で index と score）の応答も読める", () => {
  assert.deepEqual(parseRerankResponse([{ index: 1, score: 0.9 }, { index: 0, score: 0.1 }], 2), [0.1, 0.9]);
  assert.throws(() => parseRerankResponse({ nope: 1 }, 2), /results/);
});

test("再ランクに失敗しても検索は止めず、BM25 順で返して理由を添える", async () => {
  const { idx } = seeded();
  const { url, server } = await fakeServer(() => ({ broken: true }));
  try {
    const r = await searchWithRerank(idx, "病院の予定", { url, candidates: 20, timeoutMs: 5_000 });
    assert.deepEqual(r.hits.map((h) => h.id), search(idx, "病院の予定").hits.map((h) => h.id));
    assert.match(formatSearch(r), /再ランクに失敗したため BM25 順/);
  } finally {
    server.close();
  }
  const down = await searchWithRerank(idx, "病院の予定", { url: "http://127.0.0.1:1/v1/rerank", candidates: 20, timeoutMs: 2_000 });
  assert.ok(down.rerankError);
  assert.equal(down.hits.length, 3);
});
