/**
 * 厳密な JSONL の読み取り（pi の RPC 仕様：LF でのみ区切る）。
 *
 * Node の readline は U+2028・U+2029 でも行を切るが、これらは JSON 文字列の中に現れうるため使わない。
 * バイト列を UTF-8 として逐次復号し（マルチバイト文字の途中で切れても壊さない）、LF でだけ区切る。
 * 直前の CR は取り除く（CRLF も受け付ける）。
 */
import { StringDecoder } from "node:string_decoder";

export class JsonlSplitter {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  /**
   * バイト列を受け取り、完結した行を返す（末尾の未完の行は次回に持ち越す）。
   */
  push(chunk: Buffer | string): string[] {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const lines: string[] = [];
    let at = this.buffer.indexOf("\n");
    while (at >= 0) {
      let line = this.buffer.slice(0, at);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim()) lines.push(line);
      this.buffer = this.buffer.slice(at + 1);
      at = this.buffer.indexOf("\n");
    }
    return lines;
  }

  /** ストリームの終わり。改行で終わっていない最後の行があれば返す。 */
  end(): string[] {
    const rest = (this.buffer + this.decoder.end()).replace(/\r$/, "");
    this.buffer = "";
    return rest.trim() ? [rest] : [];
  }
}
