import { describe, expect, test } from "bun:test";
import {
  findTerminalHttpLinks,
  sanitizeTerminalHttpUrl,
  terminalFileUriPath,
  terminalFileTarget,
  terminalHyperlinkUrl,
} from "./terminalLinks";

describe("terminal HTTP links", () => {
  test("stops before Unicode prose punctuation", () => {
    const input = "Visit https://baidu.com。 then continue";
    expect(findTerminalHttpLinks(input).map((link) => link.url)).toEqual([
      "https://baidu.com",
    ]);
    for (const punctuation of [
      "。",
      "（",
      "）",
      "「",
      "」",
      "【",
      "】",
      "“",
      "”",
      "，",
    ]) {
      expect(
        sanitizeTerminalHttpUrl("https://baidu.com" + punctuation + "后续文本"),
      ).toBe("https://baidu.com");
    }
  });

  test("stops before zero-width and control characters", () => {
    expect(sanitizeTerminalHttpUrl("https://example.com\u200bhidden")).toBe(
      "https://example.com",
    );
    expect(sanitizeTerminalHttpUrl("https://example.com\u001b[31m")).toBe(
      "https://example.com",
    );
  });

  test("removes trailing ASCII prose punctuation", () => {
    expect(sanitizeTerminalHttpUrl("https://example.com/path!?")).toBe(
      "https://example.com/path",
    );
  });

  test("stops before unmatched ASCII opening delimiters", () => {
    const input =
      "MR !1205:https://git.example.com/acme/project/-/merge_requests/1205(commit e649debf)";
    expect(findTerminalHttpLinks(input).map((link) => link.url)).toEqual([
      "https://git.example.com/acme/project/-/merge_requests/1205",
    ]);
    expect(
      sanitizeTerminalHttpUrl("https://example.com/path[commit details"),
    ).toBe("https://example.com/path");
  });

  test("keeps normal URL path, query, fragment, and percent encoding", () => {
    expect(
      sanitizeTerminalHttpUrl(
        "https://example.com/a%20b?q=hello&lang=en#result",
      ),
    ).toBe("https://example.com/a%20b?q=hello&lang=en#result");
    expect(sanitizeTerminalHttpUrl("https://example.com/中文路径")).toBe(
      "https://example.com/中文路径",
    );
  });

  test("keeps balanced delimiters and IPv6 addresses", () => {
    expect(
      sanitizeTerminalHttpUrl("https://example.com/wiki/Function_(math)"),
    ).toBe("https://example.com/wiki/Function_(math)");
    expect(sanitizeTerminalHttpUrl("http://[::1]:8787/path")).toBe(
      "http://[::1]:8787/path",
    );
    expect(sanitizeTerminalHttpUrl("https://example.com/path) next")).toBe(
      "https://example.com/path",
    );
  });

  test("does not detect a URL embedded in another identifier", () => {
    expect(findTerminalHttpLinks("abchttps://example.com")).toEqual([]);
    expect(
      findTerminalHttpLinks("(https://one.example)。https://two.example").map(
        (link) => link.url,
      ),
    ).toEqual(["https://one.example", "https://two.example"]);
  });

  test("rejects unsupported or incomplete destinations", () => {
    expect(sanitizeTerminalHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeTerminalHttpUrl("https://")).toBeNull();
  });
});

describe("terminal OSC 8 local file URIs", () => {
  test.each([
    ["file:///tmp/docs/guide%20one.md", "/tmp/docs/guide one.md"],
    ["file://localhost/tmp/docs", "/tmp/docs"],
    ["file://LOCALHOST/tmp/guide%23notes.md", "/tmp/guide#notes.md"],
    ["file:///tmp/guide%3Fnotes.md", "/tmp/guide?notes.md"],
    ["file:///C:/docs/guide.md", "C:/docs/guide.md"],
    ["file:///tmp/%E7%95%8C.md", "/tmp/界.md"],
  ])("decodes local target %s", (uri, path) => {
    expect(terminalFileUriPath(uri)).toBe(path);
  });
  test.each([
    "file://example.com/tmp/docs",
    "file:////example.com/share",
    "file:///%2Fexample.com/share",
    "file:///%5C%5Cexample.com/share",
    "file:///tmp/%00hidden",
    "file:///tmp/%1Bhidden",
    "file:///tmp/%C2%85hidden",
    "file:///tmp/%zz",
    "file:///tmp/docs?",
    "file:///tmp/docs#",
    "file:///tmp/docs?query",
    "file:///tmp/docs#fragment",
    "file://user@localhost/tmp/docs",
    "file:relative",
    "file:/tmp/docs",
    "javascript:alert(1)",
    "data:text/html,hello",
    "vscode://extension/run",
  ])("rejects unsupported or unsafe target %s", (uri) => {
    expect(terminalFileUriPath(uri)).toBeNull();
  });
});

describe("terminal OSC 8 web links", () => {
  test("keeps the whole URI where prose detection would stop", () => {
    const uri = "https://example.com/users/O'Brien/notes?q=it's#top";
    // The prose scanner ends a URL at the apostrophe.
    expect(sanitizeTerminalHttpUrl(uri)).toBe("https://example.com/users/O");
    expect(terminalHyperlinkUrl(uri)).toBe(
      "https://example.com/users/O'Brien/notes?q=it%27s#top",
    );
    expect(terminalHyperlinkUrl("https://example.com/a,b;c!")).toBe(
      "https://example.com/a,b;c!",
    );
    expect(terminalHyperlinkUrl("HTTP://Example.com")).toBe(
      "http://example.com/",
    );
  });

  test.each([
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "file:///etc/passwd",
    "vscode://file/tmp/a",
    "//example.com/path",
    "https://",
    "https://example.com/a b",
    " https://example.com",
    "https://example.com/\u001b]8;;",
    "https://example.com/\n",
    "",
  ])("rejects %j", (uri) => {
    expect(terminalHyperlinkUrl(uri)).toBeNull();
  });

  test("a local file path keeps its apostrophe", () => {
    expect(terminalFileUriPath("file:///home/O'Brien/notes.md")).toBe(
      "/home/O'Brien/notes.md",
    );
  });
});

test("local OSC targets preserve positions and never open editor commands", () => {
  for (const scheme of ["vscode", "vscode-insiders", "cursor", "windsurf"]) {
    expect(
      terminalFileTarget(`${scheme}://file/tmp/a%20b.ts:42:5-44:10`),
    ).toEqual({
      path: "/tmp/a b.ts",
      line: 42,
      col: 5,
      end_line: 44,
      end_col: 10,
    });
    expect(terminalFileTarget(`${scheme}://extension/run`)).toBeNull();
  }
  expect(terminalFileTarget("file:///tmp/a#L12C3")).toMatchObject({
    path: "/tmp/a",
    line: 12,
    col: 3,
  });
  expect(terminalFileTarget("file:///tmp/a#L12-L20")).toMatchObject({
    line: 12,
    end_line: 20,
  });
});
