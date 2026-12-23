import { describe, expect, test } from "bun:test";
import { runHerdrCommand } from "./cli";

function fakeConfig() {
  return {
    sshHost: undefined,
    session: undefined,
    machine: undefined,
    hasExplicitSocketPath: false,
    socketPath: "/tmp/test-herdr-core.sock",
  };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    log: (message: string) => out.push(message),
    error: (message: string) => err.push(message),
  };
}

describe("runHerdrCommand", () => {
  test("ignores non-herdr commands", async () => {
    expect(await runHerdrCommand(["service", "install"], "0.0.0")).toBeNull();
    expect(await runHerdrCommand([], "0.0.0")).toBeNull();
  });

  test("prints help for bare or unknown herdr commands", async () => {
    const help = capture();
    expect(await runHerdrCommand(["herdr"], "0.0.0", help)).toBe(0);
    expect(help.out.join("\n")).toContain("thyra herdr setup");

    const unknown = capture();
    expect(await runHerdrCommand(["herdr", "restart"], "0.0.0", unknown)).toBe(
      1,
    );
    expect(unknown.err.join("\n")).toContain("unknown herdr action");
  });

  test("status reports a running server", async () => {
    const io = capture();
    const code = await runHerdrCommand(["herdr", "status"], "0.0.0", {
      ...io,
      loadConfig: () => fakeConfig() as never,
      detect: () =>
        Promise.resolve({ state: "running", version: "0.1.23", protocol: 1 }),
    });
    expect(code).toBe(0);
    expect(io.out.join("\n")).toContain("running (version 0.1.23");
  });

  test("status points missing installs at installing herdr-core", async () => {
    const io = capture();
    const code = await runHerdrCommand(["herdr", "status"], "0.0.0", {
      ...io,
      loadConfig: () => fakeConfig() as never,
      detect: () => Promise.resolve({ state: "missing" }),
    });
    expect(code).toBe(0);
    expect(io.out.join("\n")).toContain("not installed");
  });

  test("setup prints the outcome", async () => {
    const io = capture();
    const code = await runHerdrCommand(["herdr", "setup"], "0.0.0", {
      ...io,
      loadConfig: () => fakeConfig() as never,
      setup: () =>
        Promise.resolve({
          outcome: "started",
          binaryPath: "/usr/local/bin/hc",
          version: "0.1.23",
          protocol: 1,
        }),
    });
    expect(code).toBe(0);
    expect(io.out.join("\n")).toContain("Started herdr-core 0.1.23");
    expect(io.out.join("\n")).toContain("/usr/local/bin/hc");
  });

  test("uninstall says what it stopped", async () => {
    const io = capture();
    const uninstall = () => ["Stopped herdr-core."];
    expect(
      await runHerdrCommand(["herdr", "uninstall"], "0.0.0", {
        ...io,
        uninstall,
      }),
    ).toBe(0);
    expect(io.out).toEqual(["Stopped herdr-core."]);
  });

  test("setup failures print the reason and exit 1", async () => {
    const io = capture();
    const code = await runHerdrCommand(["herdr", "setup"], "0.0.0", {
      ...io,
      loadConfig: () => fakeConfig() as never,
      setup: () => Promise.reject(new Error("hc server start failed")),
    });
    expect(code).toBe(1);
    expect(io.err.join("\n")).toContain("hc server start failed");
  });
});
