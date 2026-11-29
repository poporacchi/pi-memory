/**
 * 秘密情報フィルタ（設計書 §9）。
 *
 * 認証情報らしいパターンを検出し、種類名だけを返す（値そのものは返さない・記録しない）。
 * Phase 1 の note 経路では、検出したら書き込みを拒否する。
 * 伏字化（redact）は Phase 2 の自動追記経路で使う想定で、関数だけ用意しておく。
 */

interface SecretPattern {
  kind: string;
  re: RegExp;
}

/** 検出パターン。誤検出を抑えるため、値の形まで見るものに限る。 */
const PATTERNS: SecretPattern[] = [
  { kind: "秘密鍵(PEM)", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { kind: "AWS アクセスキー", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "GitHub トークン", re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/ },
  { kind: "API キー(sk-)", re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/ },
  { kind: "Slack トークン", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { kind: "Google API キー", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { kind: "Bearer トークン", re: /\bBearer\s+[A-Za-z0-9\-._~+/]{20,}=*/i },
  { kind: "URL 埋め込みの認証情報", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]{3,}@/i },
  {
    kind: "キー=値 形式の認証情報",
    re: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b["']?\s*[:=：]\s*["']?[^\s"'、。]{6,}/i,
  },
  {
    kind: "パスワード等の記載",
    re: /(?:パスワード|暗証番号|パスコード|APIキー|API キー|トークン|シークレット)\s*(?:[:=：]|は|を)\s*["'「]?[A-Za-z0-9!#$%&*+\-./=?@^_~]{6,}/,
  },
];

/** テキスト中に見つかった秘密情報の種類（重複なし）を返す。何もなければ空配列。 */
export function detectSecrets(text: string): string[] {
  return PATTERNS.filter((p) => p.re.test(text)).map((p) => p.kind);
}

/** 該当箇所を伏字にしたテキストと、伏字にした種類を返す（Phase 2 の自動追記経路用）。 */
export function redactSecrets(text: string): { text: string; kinds: string[] } {
  const kinds: string[] = [];
  let out = text;
  for (const p of PATTERNS) {
    const global = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : `${p.re.flags}g`);
    if (global.test(out)) {
      kinds.push(p.kind);
      out = out.replace(global, `[伏字:${p.kind}]`);
    }
  }
  return { text: out, kinds };
}
