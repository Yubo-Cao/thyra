import { describe, expect, test } from "bun:test";
import {
  findTerminalFileLinkCandidates,
  terminalImagePaths,
  findTerminalSpacedFileLinkCandidates,
  TerminalFileResolutionCache,
} from "./terminalFileLinks";

describe("terminal file links", () => {
  test("rejoins only known pasted images, in order, without reading partial paths", () => {
    const local = new Map([
      ["/tmp/photo-two.png", "blob:2"],
      ["/tmp/photo-one.png", "blob:1"],
    ]);
    expect(
      terminalImagePaths(
        ["› /tmp/photo-", "one.png /tmp", "/photo-two.png docs/preview.png"],
        local,
      ),
    ).toEqual(["/tmp/photo-one.png", "/tmp/photo-two.png", "docs/preview.png"]);
    expect(terminalImagePaths(["/tmp/photo-", "three.png"], local)).toEqual([]);
  });
  test("finds files after Unicode prose punctuation and directory paths", () => {
    expect(
      findTerminalFileLinkCandidates(
        "手册。share/paper/handbook.pdf；目录：share/dataset/，评分表（docs/ratings.pdf）",
      ).map(({ path }) => path),
    ).toEqual([
      "share/paper/handbook.pdf",
      "share/dataset/",
      "docs/ratings.pdf",
    ]);
    expect(
      findTerminalFileLinkCandidates("prefix:src/app.tsx https://host/a/b"),
    ).toEqual([]);
  });
  test("finds absolute and workspace-relative file paths", () => {
    expect(
      findTerminalFileLinkCandidates(
        "Open /tmp/llm-endpoints-table.png and a/b/c.png or ./docs/guide.md.",
      ).map(({ path, absolute }) => ({ path, absolute })),
    ).toEqual([
      { path: "/tmp/llm-endpoints-table.png", absolute: true },
      { path: "a/b/c.png", absolute: false },
      { path: "./docs/guide.md", absolute: false },
    ]);
  });

  test("keeps the line separate from the resolved path", () => {
    expect(
      findTerminalFileLinkCandidates(
        "Open ./README.md, /NOTICE and src/app.tsx:42:7.",
      ).map(({ path, line }) => ({ path, line })),
    ).toEqual([
      { path: "./README.md", line: undefined },
      { path: "/NOTICE", line: undefined },
      { path: "src/app.tsx", line: 42 },
    ]);
  });

  test("handles quoted paths without extracting paths from identifiers or URLs", () => {
    expect(
      findTerminalFileLinkCandidates(
        "`src/app.tsx` orbit/path/to/file.ts https://example.com/a/b.png",
        [{ start: 38, end: 65 }],
      ).map((candidate) => candidate.path),
    ).toEqual(["src/app.tsx", "orbit/path/to/file.ts"]);
    expect(findTerminalFileLinkCandidates("prefix:src/app.tsx")).toEqual([]);
    expect(findTerminalFileLinkCandidates("../outside/file.txt")).toEqual([]);
    expect(findTerminalFileLinkCandidates("~/outside/file.txt")).toHaveLength(
      1,
    );
  });

  test.each([
    [
      "/home/yubo/data/My Project/file name.ts:12",
      [
        "/home/yubo/data/My Project/file",
        "/home/yubo/data/My Project/file name.ts",
      ],
    ],
    [
      `cat "/home/yubo/data/My Project/file name.ts"`,
      [
        "/home/yubo/data/My Project/file name.ts",
        "/home/yubo/data/My Project/file",
      ],
    ],
    [
      "'file name.ts'  other.txt  'third one.md'",
      ["file name.ts", "third one.md"],
    ],
    ["⏺ Edit(src/foo bar.ts)", ["src/foo bar.ts"]],
    ["⏺ Read(/srv/My Docs/notes.md:3:7)", ["/srv/My Docs/notes.md"]],
    ["• Edited src/foo bar.ts (+3 -1)", ["src/foo bar.ts"]],
    ["src/foo bar.ts:12:5", ["src/foo bar.ts"]],
    [
      "C:\\Users\\Me\\My Project\\a.ts:3",
      ["C:\\Users\\Me\\My", "C:\\Users\\Me\\My Project\\a.ts"],
    ],
    ["see src/app.ts for more details.", []],
    ["don't stop, it's fine", []],
    ["'../secret file.txt' and '~/x y.md'", ["~/x y.md"]],
  ])("reads spaced paths from context in %j", (text, paths) => {
    expect(
      findTerminalSpacedFileLinkCandidates(text).map(({ path }) => path),
    ).toEqual(paths);
  });

  test("keeps spaced candidates out of URLs and marks absolute ones", () => {
    const text = "https://x.test/a b.ts '/tmp/a b.md' 'D:/w x.txt'";
    expect(
      findTerminalSpacedFileLinkCandidates(text, [{ start: 0, end: 18 }]).map(
        ({ path, absolute, start }) => ({ path, absolute, start }),
      ),
    ).toEqual([
      { path: "/tmp/a b.md", absolute: true, start: 23 },
      { path: "D:/w x.txt", absolute: true, start: 37 },
      { path: "D:/w", absolute: true, start: 37 },
    ]);
  });

  test("caches positive and negative workspace resolutions", async () => {
    let calls = 0;
    const cache = new TerminalFileResolutionCache(
      async (_scopeId, _workspaceId, paths) => {
        calls += 1;
        return paths
          .filter((path) => path === "a/b/c.png")
          .map((path) => ({ candidate: path, path }));
      },
    );

    expect(
      Array.from(
        (
          await cache.resolve("alpha", "w1", ["a/b/c.png", "missing/file.png"])
        ).entries(),
      ),
    ).toEqual([["a/b/c.png", "a/b/c.png"]]);
    expect(
      await cache.resolve("alpha", "w1", ["a/b/c.png", "missing/file.png"]),
    ).toEqual(new Map([["a/b/c.png", "a/b/c.png"]]));
    expect(calls).toBe(1);

    await cache.resolve("alpha", "w2", ["a/b/c.png"]);
    await cache.resolve("beta", "w1", ["a/b/c.png"]);
    expect(calls).toBe(3);
  });

  test("expires negative results sooner than positive results", async () => {
    let now = 0;
    let exists = false;
    let calls = 0;
    const cache = new TerminalFileResolutionCache(
      async (_scopeId, _workspaceId, paths) => {
        calls += 1;
        return exists ? paths.map((path) => ({ candidate: path, path })) : [];
      },
      { positiveTtlMs: 100, negativeTtlMs: 10, now: () => now },
    );

    expect(await cache.resolve("alpha", "w1", ["a/b/c.png"])).toEqual(
      new Map(),
    );
    exists = true;
    now = 9;
    expect(await cache.resolve("alpha", "w1", ["a/b/c.png"])).toEqual(
      new Map(),
    );
    now = 10;
    expect(await cache.resolve("alpha", "w1", ["a/b/c.png"])).toEqual(
      new Map([["a/b/c.png", "a/b/c.png"]]),
    );
    now = 109;
    expect(await cache.resolve("alpha", "w1", ["a/b/c.png"])).toEqual(
      new Map([["a/b/c.png", "a/b/c.png"]]),
    );
    expect(calls).toBe(2);
  });

  test("does not publish or cache a resolution after its connection scope retires", async () => {
    let currentScope = "alpha";
    let complete!: (files: Array<{ candidate: string; path: string }>) => void;
    let calls = 0;
    const cache = new TerminalFileResolutionCache(
      async () => {
        calls += 1;
        return new Promise((resolve) => {
          complete = resolve;
        });
      },
      { isScopeCurrent: (scopeId) => scopeId === currentScope },
    );

    const stale = cache.resolve("alpha", "same", ["same/file.txt"]);
    currentScope = "beta";
    complete([{ candidate: "same/file.txt", path: "alpha/file.txt" }]);
    expect(await stale).toEqual(new Map());

    currentScope = "alpha";
    const retry = cache.resolve("alpha", "same", ["same/file.txt"]);
    expect(calls).toBe(2);
    complete([{ candidate: "same/file.txt", path: "alpha/file.txt" }]);
    expect(await retry).toEqual(new Map([["same/file.txt", "alpha/file.txt"]]));
  });
});

test("Codex locations include a basename, columns, ranges and home paths", () => {
  expect(
    findTerminalFileLinkCandidates(
      "label (README.md:74) /tmp/a:42-44 ~/x/y.ts:42:5-44:10 src/a.rs:42\u201344 app.swift#L12C3 path:42-44 Makefile:42:5-44:10",
    ).map(({ path, line, col, end_line, end_col }) => [
      path,
      line,
      col,
      end_line,
      end_col,
    ]),
  ).toEqual([
    ["README.md", 74, undefined, undefined, undefined],
    ["/tmp/a", 42, undefined, 44, undefined],
    ["~/x/y.ts", 42, 5, 44, 10],
    ["src/a.rs", 42, undefined, 44, undefined],
    ["app.swift", 12, 3, undefined, undefined],
    ["path", 42, undefined, 44, undefined],
    ["Makefile", 42, 5, 44, 10],
  ]);
  expect(findTerminalFileLinkCandidates("version 1.2 e.g.")).toEqual([]);
});
