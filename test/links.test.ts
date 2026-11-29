/**
 * Phase 3 受け入れ条件：ノート間リンクが、Markdown 本文を書き換えずに結果へ添えられること。
 * 類似度リンクの確認には、決まったベクトルを返す偽の埋め込みサーバーを使う。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { updateEmbeddings } from "../src/embed.ts";
import { formatLinks, linksOf, personAliases, rebuildLinks } from "../src/links.ts";
import { forget } from "../src/ops.ts";
import { formatSearch, get, search } from "../src/search.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";
import { sha256 } from "../src/store.ts";
import { openFixture } from "./eval/evaluate.ts";

const S = DEFAULT_SETTINGS;

function snapshot(dir: string): string {
  return ["MEMORY.md", "people/INDEX.md", "memory/2026-11-20.md", "memory/2026-11-25.md"]
    .map((f) => sha256(readFileSync(join(dir, f), "utf8")))
    .join();
}

/** 「駐車場」を含む文には同じベクトル、それ以外は文ごとに直交に近いベクトルを返す偽サーバー。 */
async function fakeEmbed(): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const { input } = JSON.parse(raw) as { input: string[] };
      const data = input.map((t, index) => {
        const v = new Array(64).fill(0);
        if (t.includes("駐車場")) v[0] = 1;
        else v[(t.length * 7 + t.charCodeAt(0)) % 63 + 1] = 1;
        return { index, embedding: v };
      });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/embeddings`, server };
}

test("people/INDEX.md の名前と姓らしい呼び名を取り出す", () => {
  const index = openFixture();
  const p = personAliases(index.dir);
  assert.deepEqual(p.find((x) => x.name === "山田太郎")!.aliases, ["山田太郎", "山田"]);
  assert.deepEqual(p.find((x) => x.name === "恵子")!.aliases, ["恵子"]);
});

test("置換関係と同じ人物のリンクを索引側に作り、Markdown は書き換えない", () => {
  const index = openFixture();
  const before = snapshot(index.dir);
  const n = rebuildLinks(index, S);
  assert.ok(n > 0);
  assert.equal(snapshot(index.dir), before, "正本は変わらない");

  const sup = linksOf(index, "c0000112", 5);
  assert.deepEqual({ ...sup[0] }, { dst: "c0000102", kind: "supersede", label: "置換元" });
  const yamada = linksOf(index, "c0000108", 10).filter((l) => l.kind === "person");
  assert.ok(yamada.some((l) => l.dst === "c0000117" && l.label === "同じ人物: 山田太郎"));
  assert.ok(!yamada.some((l) => l.dst === "c0000110"), "別人（佐藤）とはつながない");
});

test("search と get の結果に「関連」を1行添える。最大件数を守る", () => {
  const index = openFixture();
  rebuildLinks(index, S);
  const related = (id: string) => formatLinks(linksOf(index, id, 2));
  const text = formatSearch(search(index, "予算案"), related);
  assert.match(text, /\[c:c0000112\].*\n {3}関連: c:c0000102（置換元）/);
  const g = get(index, "c:c0000117", related);
  assert.match(g, /\n関連: c:c0000\d+（同じ人物: 山田太郎）、c:c0000\d+（同じ人物: 山田太郎）$/);
  assert.equal(linksOf(index, "c0000117", 2).length, 2);
});

test("忘却したエントリは関連に出さない", () => {
  const index = openFixture();
  forget(index, "c:c0000101", "", new Date("2026-11-28T12:00:00"));
  rebuildLinks(index, S);
  assert.ok(!linksOf(index, "c0000108", 10).some((l) => l.dst === "c0000101"));
});

test("埋め込みがあれば類似度のリンクも作る（Markdown は書き換えない）", async () => {
  const index = openFixture();
  const { url, server } = await fakeEmbed();
  try {
    const before = snapshot(index.dir);
    await updateEmbeddings(index, { url, model: "bge-m3", timeoutMs: 5_000, batchSize: 8 });
    rebuildLinks(index, S);
    assert.equal(snapshot(index.dir), before);
    const sim = linksOf(index, "c0000104", 10).filter((l) => l.kind === "similar").map((l) => l.dst).sort();
    assert.deepEqual(sim, ["a0000008", "c0000115"]);
  } finally {
    server.close();
  }
});
