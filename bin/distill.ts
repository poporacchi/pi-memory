/**
 * 夜間蒸留の起動スクリプト（systemd ユーザータイマーから毎日 03:30 に呼ぶ想定。§21 追補10 の10）。
 *
 * 使い方: node bin/distill.ts [--date YYYY-MM-DD] [--model provider/id]
 *   - ストアは環境変数 PI_MEMORY_DIR（必須。夜間処理は固定ストアだけを対象にする）
 *   - 対象日の既定は前日（ローカル時刻）、モデルの既定は settings.json の distill.model（Flash-Next）
 *
 * pi を `-p --tools review_submit` で起動し、蒸留モード（PI_MEMORY_DISTILL_DATE）の拡張に材料を渡させる。
 * 提出が無いまま pi が終わったら、台帳に失敗を記録して終了コード 1 を返す（systemd の失敗として見える）。
 */
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMaterials, DISTILL_INSTRUCTION, DISTILL_TOOL, recordDistillFailure } from "../src/distill.ts";
import { MemoryIndex } from "../src/index-db.ts";
import { loadSettings } from "../src/settings.ts";
import { localStamp, storeExists, withLock } from "../src/store.ts";

const EXTENSION = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "extension.ts");
const TIMEOUT_MS = 20 * 60_000;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function yesterday(now = new Date()): string {
  const d = new Date(now);
  d.setDate(d.getDate() - 1);
  return localStamp(d).date;
}

function main(): number {
  const dir = process.env.PI_MEMORY_DIR?.trim();
  if (!dir || !storeExists(dir)) {
    console.error("[distill] PI_MEMORY_DIR に既存のストアを指定してください");
    return 2;
  }
  const date = arg("date") ?? yesterday();
  const settings = loadSettings(dir);
  const model = arg("model") ?? settings.distill.model;
  const index = new MemoryIndex(dir);
  try {
    index.sync();
    if (!buildMaterials(index, date, settings.distill.maxInputChars, { demoteAfterDays: settings.distill.demoteAfterDays })) {
      withLock(dir, () =>
        index.ledger.append([{ ev: "distill", ts: new Date().toISOString(), date, model, status: "empty", proposals: 0 }]),
      );
      console.log(`[distill] ${date} の日次ノートが無いか空のため、何もしませんでした`);
      return 0;
    }
    const before = index.ledger.events().length;
    const r = spawnSync(
      "pi",
      ["-p", "--no-session", "--model", model, "--tools", DISTILL_TOOL, "-e", EXTENSION, DISTILL_INSTRUCTION],
      {
        cwd: dir,
        env: { ...process.env, PI_MEMORY_DIR: dir, PI_MEMORY_DISTILL_DATE: date, PI_MEMORY_DISTILL_MODEL: model },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: TIMEOUT_MS,
      },
    );
    const done = index.ledger
      .events()
      .slice(before)
      .find((e) => e.ev === "distill" && e.date === date && e.status !== "failed");
    if (done && done.ev === "distill") {
      console.log(`[distill] ${date} の反映案を REVIEW.md に出しました（${model}、${done.proposals}件）`);
      // 蒸留ログ（journal）：出さなかった候補を理由ごとに（本文は出さない。ID と照合方法だけ）
      for (const x of done.excluded ?? []) {
        console.log(`[distill] ${x.reason}（${x.stage === "generate" ? "生成時" : "書き込み時"}の照合、${x.via}${x.id ? ` c:${x.id}` : ""}）`);
      }
      return 0;
    }
    // 台帳には平文を残さないため、原因は終了状態だけを記録する（詳細は journal の標準エラーに出る）
    const why = r.error ? `起動失敗: ${r.error.message}` : `提出なしで終了（exit ${r.status ?? r.signal}）`;
    recordDistillFailure(index, date, model, why);
    console.error(`[distill] 失敗: ${why}\n${(r.stderr ?? "").slice(-2000)}`);
    return 1;
  } finally {
    index.close();
  }
}

process.exitCode = main();
