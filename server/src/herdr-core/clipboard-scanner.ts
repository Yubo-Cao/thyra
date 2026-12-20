const MARKER = "\x1b]52;";
/** The longest unterminated copy kept between chunks (base64 of ~750 KB). */
const MAX_CARRY = 1024 * 1024;
const COPY = /\x1b\]52;[^;\x07\x1b]*;([A-Za-z0-9+/=]*)(?:\x07|\x1b\\)/g;

/**
 * Finds OSC 52 clipboard writes (`ESC ] 52 ; <sel> ; <base64> BEL|ST`) in a
 * terminal's raw output, including one split across stream chunks, so pages
 * receive `terminal_clipboard` pushes. Queries (`?`) are left to the core.
 */
export class ClipboardScanner {
  private carry = "";

  reset() {
    this.carry = "";
  }

  feed(bytes: Uint8Array): string[] {
    const chunk = Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString("latin1");
    if (!this.carry && !chunk.includes("\x1b")) return [];
    const text = this.carry + chunk;
    this.carry = "";
    const copies: string[] = [];
    let end = 0;
    for (const match of text.matchAll(COPY)) {
      if (match[1]) copies.push(match[1]);
      end = match.index + match[0].length;
    }
    const start = text.lastIndexOf(MARKER);
    if (start >= end && !/\x07|\x1b\\/.test(text.slice(start))) {
      // An unterminated copy continues in the next chunk.
      if (text.length - start <= MAX_CARRY) this.carry = text.slice(start);
    } else {
      // Or the marker itself may be split: keep a trailing prefix of it.
      for (let n = Math.min(MARKER.length - 1, text.length); n > 0; n--) {
        if (text.endsWith(MARKER.slice(0, n))) {
          this.carry = text.slice(-n);
          break;
        }
      }
    }
    return copies;
  }
}
