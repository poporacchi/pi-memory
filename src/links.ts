/**
 * ノート間リンク（設計書 §4「ノート間リンクは索引側に閉じる」、§21 追補10 の決定）。
 *
 * - 保存先は index.sqlite の links 表だけ（派生データ）。Markdown 本文は書き換えない。正本からいつでも作り直せる。
 * - 作り方は3種類：
 *   supersede：台帳の置換関係（置換元・置換先）
 *   person   ：people/INDEX.md の名前が両方の本文に出てくる（同じ人物）
 *   similar  ：埋め込みのコサイン類似度が links.minSimilarity 以上（埋め込みがあるときだけ）
 * - 忘却済み・置換で無効になったエントリ（置換関係を除く）と墓標行はリンクに含めない。
 * - search と get の結果に「関連: …」の短い1行として添える。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "./entries.ts";
import { cosine, loadVectors } from "./embed.ts";
import type { MemoryIndex } from "./index-db.ts";
import type { Settings } from "./settings.ts";

export type LinkKind = "supersede" | "person" | "similar";

export interface Link {
  dst: string;
  kind: LinkKind;
  label: string;
}

function ensureTable(index: MemoryIndex): void {
  index.db.exec(
    "CREATE TABLE IF NOT EXISTS links (src TEXT, dst TEXT, kind TEXT, label TEXT, score REAL, PRIMARY KEY (src, dst, kind))",
  );
}

/**
 * people/INDEX.md の名前と、本文で照合する呼び名。
 * 「山田太郎：…」なら「山田太郎」と姓らしい先頭2文字「山田」（4文字以上の名前だけ。2〜3文字の名前は全体のみ）。
 */
export function personAliases(dir: string): Array<{ name: string; aliases: string[] }> {
  const path = join(dir, "people", "INDEX.md");
  if (!existsSync(path)) return [];
  const out: Array<{ name: string; aliases: string[] }> = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = /^[-*+]\s+([^：:（(]+?)\s*(?:[（(]([^）)]*)[）)])?\s*[：:]/.exec(stripComments(line));
    if (!m) continue;
    const name = m[1].trim();
    const aliases = new Set([name]);
    for (const a of (m[2] ?? "").split(/[、,]/)) if (a.trim()) aliases.add(a.trim());
    if ([...name].length >= 4) aliases.add([...name].slice(0, 2).join(""));
    out.push({ name, aliases: [...aliases] });
  }
  return out;
}

/** links 表を作り直す（同期の後に呼ぶ）。戻り値はリンク数。 */
export function rebuildLinks(index: MemoryIndex, settings: Settings): number {
  ensureTable(index);
  index.db.exec("DELETE FROM links");
  if (!settings.links.enabled) return 0;
  const hidden = index.hiddenIds();
  const rows = (index.db
    .prepare("SELECT id, path, body, date FROM entries WHERE id IS NOT NULL AND forgets IS NULL")
    .all() as Array<{ id: string; path: string; body: string; date: string | null }>).filter((r) => r.path !== "people/INDEX.md");
  const visible = rows.filter((r) => !hidden.has(r.id));
  const ins = index.db.prepare("INSERT OR IGNORE INTO links (src, dst, kind, label, score) VALUES (?, ?, ?, ?, ?)");
  const ids = new Set(rows.map((r) => r.id));
  let n = 0;
  index.db.exec("BEGIN");
  try {
    // 置換関係（台帳）。無効化済みの側も含める（置換の経緯をたどれるように）
    // create の supersedes と invalidate の by の両方から作る（どちらか一方だけの台帳もある）
    const state = index.ledger.state();
    const pairs = new Set<string>();
    for (const s of state.values()) {
      if (s.supersedes) pairs.add(`${s.id}\0${s.supersedes}`);
      if (s.invalidated_by) pairs.add(`${s.invalidated_by}\0${s.id}`);
    }
    for (const pair of pairs) {
      const [neu, old] = pair.split("\0");
      if (state.get(neu)?.forgotten_at || state.get(old)?.forgotten_at || !ids.has(neu) || !ids.has(old)) continue;
      ins.run(neu, old, "supersede", "置換元", 1);
      ins.run(old, neu, "supersede", "置換先", 1);
      n += 2;
    }
    // 同じ人物
    for (const p of personAliases(index.dir)) {
      const hits = visible.filter((r) => p.aliases.some((a) => r.body.includes(a)));
      for (const a of hits) for (const b of hits) if (a.id !== b.id) {
        ins.run(a.id, b.id, "person", `同じ人物: ${p.name}`, b.date ? Date.parse(b.date) : 0);
        n++;
      }
    }
    // 意味の近さ（埋め込みがあるとき）
    const vecs = loadVectors(index, settings.embedding.model);
    const vis = visible.filter((r) => vecs.has(r.id));
    for (const a of vis) {
      for (const b of vis) {
        if (a.id >= b.id) continue;
        const s = cosine(vecs.get(a.id)!, vecs.get(b.id)!);
        if (s < settings.links.minSimilarity) continue;
        ins.run(a.id, b.id, "similar", `類似 ${s.toFixed(2)}`, s);
        ins.run(b.id, a.id, "similar", `類似 ${s.toFixed(2)}`, s);
        n += 2;
      }
    }
    index.db.exec("COMMIT");
  } catch (e) {
    index.db.exec("ROLLBACK");
    throw e;
  }
  return n;
}

/** 1エントリの関連（置換 → 類似度の高い順 → 新しい順、最大 maxPerEntry 件。同じ相手は1回だけ）。 */
export function linksOf(index: MemoryIndex, id: string, max: number): Link[] {
  ensureTable(index);
  const hidden = index.hiddenIds();
  const rows = index.db
    .prepare(
      `SELECT dst, kind, label FROM links WHERE src = ?
       ORDER BY CASE kind WHEN 'supersede' THEN 0 WHEN 'similar' THEN 1 ELSE 2 END, score DESC`,
    )
    .all(id) as unknown as Link[];
  const seen = new Set<string>();
  const out: Link[] = [];
  for (const r of rows) {
    if (seen.has(r.dst) || (r.kind !== "supersede" && hidden.has(r.dst))) continue;
    seen.add(r.dst);
    out.push(r);
    if (out.length >= max) break;
  }
  return out;
}

/** 「関連: c:x（置換元）、c:y（同じ人物: 山田太郎）」の形にする。無ければ空文字。 */
export function formatLinks(links: Link[]): string {
  return links.length ? `関連: ${links.map((l) => `c:${l.dst}（${l.label}）`).join("、")}` : "";
}
