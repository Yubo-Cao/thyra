import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertManagedSetupAllowed,
  detectHerdrSetup,
  findHerdrBinary,
  setupHerdr,
} from "./bootstrap";

const trash: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "thyra-herdr-bootstrap-"));
  trash.push(dir);
  return dir;
}
afterEach(() => {
  while (trash.length) {
    const dir = trash.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const reachablePing = () => Promise.resolve({ version: "0.1.23", protocol: 1 });
const failingPing = () => Promise.reject(new Error("ENOENT: no socket"));

describe("assertManagedSetupAllowed", () => {
  test("rejects SSH, remote machine, or custom socket targets", () => {
    expect(() => assertManagedSetupAllowed({ sshHost: "box" })).toThrow(
      "not SSH connections",
    );
    expect(() => assertManagedSetupAllowed({ machine: "gpu1" })).toThrow(
      "remote machine profiles",
    );
    expect(() =>
      assertManagedSetupAllowed({ hasExplicitSocketPath: true }),
    ).toThrow("default socket path");
    expect(() => assertManagedSetupAllowed({})).not.toThrow();
    expect(() => assertManagedSetupAllowed({ session: "work" })).not.toThrow();
  });
});

describe("findHerdrBinary", () => {
  test("prefers hc on PATH over ~/.local/bin", () => {
    const homeDir = scratch();
    const localBin = join(homeDir, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    writeFileSync(join(localBin, "hc"), "local");
    const pathDir = scratch();
    writeFileSync(join(pathDir, "hc"), "path");
    expect(
      findHerdrBinary({ platform: "linux", homeDir, pathEnv: pathDir }),
    ).toBe(join(pathDir, "hc"));
  });

  test("falls back to ~/.local/bin/hc", () => {
    const homeDir = scratch();
    const localBin = join(homeDir, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    writeFileSync(join(localBin, "hc"), "local");
    expect(findHerdrBinary({ platform: "linux", homeDir, pathEnv: "" })).toBe(
      join(localBin, "hc"),
    );
  });

  test("returns null when no hc binary exists", () => {
    expect(
      findHerdrBinary({ platform: "linux", homeDir: scratch(), pathEnv: "" }),
    ).toBeNull();
  });

  test("looks for hc.exe on Windows", () => {
    const homeDir = scratch();
    const pathDir = scratch();
    writeFileSync(join(pathDir, "hc.exe"), "exe");
    expect(
      findHerdrBinary({ platform: "win32", homeDir, pathEnv: pathDir }),
    ).toBe(join(pathDir, "hc.exe"));
  });
});

describe("detectHerdrSetup", () => {
  test("reports a reachable server as running", async () => {
    const state = await detectHerdrSetup({ ping: reachablePing });
    expect(state).toEqual({
      state: "running",
      version: "0.1.23",
      protocol: 1,
    });
  });

  test("distinguishes installed-but-down from missing", async () => {
    const homeDir = scratch();
    const pathDir = scratch();
    writeFileSync(join(pathDir, "hc"), "path");
    const deps = {
      ping: failingPing,
      platform: "linux",
      homeDir,
      pathEnv: pathDir,
    };
    expect(await detectHerdrSetup(deps)).toEqual({
      state: "installed",
      binaryPath: join(pathDir, "hc"),
    });
    expect(
      await detectHerdrSetup({ ...deps, homeDir: scratch(), pathEnv: "" }),
    ).toEqual({ state: "missing" });
  });
});

describe("setupHerdr", () => {
  test("does nothing when herdr-core is already running", async () => {
    let starts = 0;
    const result = await setupHerdr({
      ping: reachablePing,
      startServer: () => {
        starts += 1;
      },
    });
    expect(result).toEqual({
      outcome: "already-running",
      version: "0.1.23",
      protocol: 1,
    });
    expect(starts).toBe(0);
  });

  test("starts an installed hc binary and waits for ping", async () => {
    const homeDir = scratch();
    const pathDir = scratch();
    const binaryPath = join(pathDir, "hc");
    writeFileSync(binaryPath, "path");
    const started: string[] = [];
    let pings = 0;
    const result = await setupHerdr({
      platform: "linux",
      homeDir,
      pathEnv: pathDir,
      ping: () => {
        pings += 1;
        return pings < 2 ? failingPing() : reachablePing();
      },
      startServer: (path) => {
        started.push(path);
      },
      sleep: () => Promise.resolve(),
    });
    expect(result).toEqual({
      outcome: "started",
      binaryPath,
      version: "0.1.23",
      protocol: 1,
    });
    expect(started).toEqual([binaryPath]);
  });

  test("fails when hc is missing", async () => {
    await expect(
      setupHerdr({
        platform: "linux",
        homeDir: scratch(),
        pathEnv: "",
        ping: failingPing,
      }),
    ).rejects.toThrow("is not installed");
  });

  test("fails when herdr-core never becomes reachable after start", async () => {
    const pathDir = scratch();
    writeFileSync(join(pathDir, "hc"), "path");
    await expect(
      setupHerdr({
        platform: "linux",
        homeDir: scratch(),
        pathEnv: pathDir,
        ping: failingPing,
        startServer: () => {},
        startTimeoutMs: 1,
        sleep: () => Promise.resolve(),
      }),
    ).rejects.toThrow("did not become reachable");
  });

  test("fails fast for SSH or customized setups", async () => {
    await expect(
      setupHerdr({ guard: { sshHost: "box" }, ping: failingPing }),
    ).rejects.toThrow("not SSH connections");
  });
});
