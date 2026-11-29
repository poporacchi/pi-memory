/**
 * 取り込みヘルパーのテスト用の模擬 pi（`pi -p … <指示文>` の代わり）。
 * 指示文のコードブロックの各行を、記憶拡張の memory ツールと同じ note() で記録する。
 * FAKE_PI_MODE で振る舞いを変える：alter（文を改変して記録）、observed（種別を誤る）、crash（記録せず異常終了）。
 * FAKE_PI_ARGV_OUT があれば、受け取った引数と PI_MEMORY_DIR をそこへ書く（起動方法の確認用）。
 */
import { writeFileSync } from "node:fs";
import { MemoryIndex } from "../../src/index-db.ts";
import { note } from "../../src/ops.ts";

const args = process.argv.slice(2);
if (process.env.FAKE_PI_ARGV_OUT) {
  writeFileSync(process.env.FAKE_PI_ARGV_OUT, JSON.stringify({ args, store: process.env.PI_MEMORY_DIR, cwd: process.cwd() }));
}
const mode = process.env.FAKE_PI_MODE ?? "";
if (mode === "crash") process.exit(3);
const instruction = args.at(-1) ?? "";
const lines = /```\n([\s\S]*?)\n```/.exec(instruction)?.[1].split("\n") ?? [];
const idx = new MemoryIndex(process.env.PI_MEMORY_DIR!);
for (const line of lines) {
  const text = mode === "alter" ? line.replace(/（取得用URL: [^）]+）/, "") : line;
  note(idx, text, 3, new Date(), undefined, mode === "observed" ? "observed" : "external");
}
idx.close();
console.log("完了");
