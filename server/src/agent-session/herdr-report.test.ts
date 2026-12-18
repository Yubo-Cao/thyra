import { expect, test } from "bun:test";
import {
  createHerdrReporter,
  encodeOsc7501,
  encodeOsc7501Clear,
  herdrStateOf,
} from "./herdr-report";

test("session statuses map to herdr-core OSC 7501 states", () => {
  expect(herdrStateOf("starting")).toBe("idle");
  expect(herdrStateOf("idle")).toBe("idle");
  expect(herdrStateOf("running")).toBe("working");
  expect(herdrStateOf("awaiting_approval")).toBe("blocked");
});

test("encodes OSC 7501 records with base64 message and ST terminator", () => {
  expect(encodeOsc7501({ state: "working", app: "claude" })).toBe(
    "\x1b]7501;state=working:app=claude\x1b\\",
  );
  expect(
    encodeOsc7501({
      state: "blocked",
      app: "codex",
      message: "Run: rm -rf build",
    }),
  ).toBe(
    `\x1b]7501;state=blocked:app=codex:msg=${Buffer.from("Run: rm -rf build").toString("base64")}\x1b\\`,
  );
  expect(encodeOsc7501Clear()).toBe("\x1b]7501;state=clear\x1b\\");
});

test("emits one OSC 7501 sequence per state change and clears once on release", async () => {
  const written: string[] = [];
  const reporter = createHerdrReporter({
    kind: "codex",
    write: (text) => written.push(text),
  });
  reporter.report("idle");
  reporter.report("working");
  reporter.report("working");
  reporter.report("blocked", "Run: rm -rf build");
  await reporter.release();
  await reporter.release();
  reporter.report("idle");

  expect(written).toEqual([
    encodeOsc7501({ state: "idle", app: "codex" }),
    encodeOsc7501({ state: "working", app: "codex" }),
    encodeOsc7501({
      state: "blocked",
      app: "codex",
      message: "Run: rm -rf build",
    }),
    encodeOsc7501Clear(),
  ]);
});
