/**
 * 受け入れ条件：秘密情報フィルタが note 経路で働くこと（設計書 §9）。
 * テストセットはダミーの認証情報だけで作る。実在のキーは使わない。
 * ダミー値は、リポジトリの秘密情報スキャナに誤検知されないよう実行時に組み立てる。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { note } from "../src/ops.ts";
import { detectSecrets, redactSecrets } from "../src/secrets.ts";
import { NOW, TODAY, makeStore, openIndex, readStoreFile } from "./helpers.ts";

const x = (n: number, ch = "x") => ch.repeat(n);

/** 検出されるべきダミー（種類名 → 文例）。 */
export const POSITIVE: Array<[string, string]> = [
  ["秘密鍵(PEM)", `鍵はこれ\n-----BEGIN ${"OPENSSH"} PRIVATE KEY-----\nAAAA`],
  ["AWS アクセスキー", `aws のキー ${"AKIA"}${"EXAMPLE0DUMMY000"}`],
  ["GitHub トークン", `トークン ${"ghp"}_${x(36, "a")}`],
  ["GitHub トークン", `${"github"}_pat_${x(40, "B")}`],
  ["API キー(sk-)", `OPENAI ${"sk"}-proj-${x(30, "Z")}`],
  ["API キー(sk-)", `${"sk"}-ant-api03-${x(40, "q")}`],
  ["Slack トークン", `${"xox"}b-1234567890-${x(12, "d")}`],
  ["Google API キー", `${"AIza"}${x(35, "S")}`],
  ["JWT", `${"eyJ"}${x(20, "h")}.${"eyJ"}${x(20, "p")}.${x(20, "s")}`],
  ["Bearer トークン", `Authorization: Bearer ${x(32, "t")}`],
  ["URL 埋め込みの認証情報", `postgres://admin:${"dummyPass"}@db.example.test/app`],
  ["キー=値 形式の認証情報", `password=${"Dummy-Pa55"}`],
  ["キー=値 形式の認証情報", `API_KEY: "${x(24, "k")}"`],
  ["パスワード等の記載", `Wi-Fi のパスワードは ${"dummy1234"} です`],
  ["パスワード等の記載", `暗証番号：${"000000"}`],
];

/** 誤検出してはいけない普通の文。 */
export const NEGATIVE: string[] = [
  "来週パスワードを変更する予定",
  "トークンの数え方は安全側の概算にする",
  "token 数の上限は 600",
  "password の扱いは §9 を参照",
  "API キーは環境変数で渡し、コードには書かない",
  "https://pi.dev/docs/latest/quickstart を読む",
  "sk-learn を使った前処理",
  "secret: なし",
  "Bearer 認証を使う設計",
  "病院の予定は火曜日 14:00",
];

test("ダミーの認証情報はすべて、期待した種類で検出される", () => {
  for (const [kind, text] of POSITIVE) {
    assert.ok(detectSecrets(text).includes(kind), `${kind} を検出できない: ${text.slice(0, 20)}…`);
  }
});

test("普通の文は誤検出しない", () => {
  for (const text of NEGATIVE) assert.deepEqual(detectSecrets(text), [], text);
});

test("note は秘密情報を含む本文を拒否し、ファイルに何も書かない。エラーに値は含めない", () => {
  const dir = makeStore();
  const idx = openIndex(dir);
  for (const [, text] of POSITIVE) {
    assert.throws(
      () => note(idx, `メモ: ${text}`, undefined, NOW),
      (e: Error) => /秘密情報らしい内容/.test(e.message) && !e.message.includes(text.split(/\s/).pop()!),
    );
  }
  assert.ok(!existsSync(join(dir, TODAY)), "日次ノートは作られていない");
  note(idx, NEGATIVE[0], undefined, NOW);
  assert.match(readStoreFile(dir, TODAY), /来週パスワードを変更する予定/);
});

test("redactSecrets は該当箇所だけを伏字にする（Phase 2 の自動追記経路用）", () => {
  const r = redactSecrets(`接続先 ${POSITIVE[10][1]} を使う`);
  assert.deepEqual(r.kinds, ["URL 埋め込みの認証情報"]);
  assert.match(r.text, /^接続先 \[伏字:URL 埋め込みの認証情報\]/);
  assert.doesNotMatch(r.text, /dummyPass/);
});
