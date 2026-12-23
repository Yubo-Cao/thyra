import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertManagedSetupAllowed,
  detectHerdrSetup,
  findHerdrBinary,
  resumeHerdr,
  setupHerdr,
  stopManagedHerdr,
} from "./bootstrap";
import { installVerifiedHerdr } from "./release";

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

  test("installs a missing herdr-core, then resumes and stops only its own", async () => {
    const homeDir = scratch();
    const binaryPath = join(homeDir, ".local", "bin", "herdr-core");
    const started: string[] = [];
    let running = false;
    const deps = {
      platform: "linux",
      homeDir,
      pathEnv: "",
      ping: () => (running ? reachablePing() : failingPing()),
      installRelease: async () => {
        mkdirSync(join(binaryPath, ".."), { recursive: true });
        writeFileSync(binaryPath, "core");
        return binaryPath;
      },
      startServer: (path: string) => {
        started.push(path);
        running = true;
      },
    };
    // Nothing to resume or stop until Thyra has set herdr-core up.
    expect(await resumeHerdr(deps)).toBeNull();
    expect(stopManagedHerdr(deps)).toBe(false);
    expect(await setupHerdr(deps)).toMatchObject({
      outcome: "installed-and-started",
      binaryPath,
    });
    running = false;
    expect(await resumeHerdr(deps)).toMatchObject({ outcome: "started" });
    expect(started).toEqual([binaryPath, binaryPath]);

    const ran: string[][] = [];
    const run = (argv: string[]) => ran.push(argv) - 1;
    expect(stopManagedHerdr({ ...deps, run })).toBe(true);
    expect(ran).toEqual([[binaryPath, "server", "stop"]]);
    running = false;
    expect(await resumeHerdr(deps)).toBeNull();
  });

  test("unpacks the pinned archive and records it for the installer", async () => {
    const homeDir = scratch();
    const contents = scratch();
    writeFileSync(join(contents, "herdr-core"), "core");
    const archive = join(contents, "core.tar.gz");
    Bun.spawnSync(["tar", "-C", contents, "-czf", archive, "herdr-core"]);
    const bytes = new Uint8Array(readFileSync(archive));
    const digest = (value: string | Uint8Array) =>
      createHash("sha256").update(value).digest("hex");
    const deps = {
      platform: "linux",
      arch: "x64",
      homeDir,
      download: async () => bytes,
    };
    await expect(installVerifiedHerdr(deps)).rejects.toThrow("checksum");
    const expectedSha256 = digest(bytes);
    const binary = await installVerifiedHerdr({ ...deps, expectedSha256 });
    expect(readFileSync(binary, "utf8")).toBe("core");
    expect(
      readFileSync(
        join(homeDir, ".config", "thyra", "installer-core.sha256"),
        "utf8",
      ),
    ).toBe(`${digest("core")}\n${expectedSha256}\n`);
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
