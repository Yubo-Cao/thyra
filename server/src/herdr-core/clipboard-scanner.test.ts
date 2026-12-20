import { describe, expect, test } from "bun:test";
import { ClipboardScanner } from "./clipboard-scanner";

const copy = (b64: string, end = "\x07") => `\x1b]52;c;${b64}${end}`;
const bytes = (text: string) => Buffer.from(text, "latin1");

describe("clipboard scanner", () => {
  test("finds copies split at every byte across two chunks", () => {
    const stream = `before ${copy("aGVsbG8=")} middle ${copy("d29ybGQ=", "\x1b\\")} after`;
    for (let at = 0; at <= stream.length; at++) {
      const scanner = new ClipboardScanner();
      const found = [
        ...scanner.feed(bytes(stream.slice(0, at))),
        ...scanner.feed(bytes(stream.slice(at))),
      ];
      expect(found).toEqual(["aGVsbG8=", "d29ybGQ="]);
    }
  });

  test("ignores queries and keeps nothing after them", () => {
    const scanner = new ClipboardScanner();
    expect(scanner.feed(bytes("\x1b]52;c;?\x07 plain output"))).toEqual([]);
    expect(scanner.feed(bytes(copy("eA==")))).toEqual(["eA=="]);
  });

  test("a reset drops a copy cut off by a repaint", () => {
    const scanner = new ClipboardScanner();
    scanner.feed(bytes("\x1b]52;c;aGVs"));
    scanner.reset();
    expect(scanner.feed(bytes("bG8=\x07"))).toEqual([]);
  });
});
