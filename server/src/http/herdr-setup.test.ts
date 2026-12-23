import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LocalConnectionProfile } from "../connections/profiles";
import { assertManagedSetupAllowed } from "../herdr/bootstrap";
import {
  createHerdrSetupHandlers,
  herdrSetupGuardForProfile,
} from "./herdr-setup";

test("setup guard uses the configured profile even without a ready runtime", () => {
  const config = {
    socketPath: "/tmp/herdr-core.sock",
    hasExplicitSocketPath: false,
  };
  const local: LocalConnectionProfile = {
    id: "local",
    label: "Local",
    type: "local",
    socket_path: "",
    session: "",
    machine: "",
    auto_connect: true,
  };
  expect(() =>
    assertManagedSetupAllowed(herdrSetupGuardForProfile(config, local)),
  ).not.toThrow();
  for (const profile of [
    { ...local, socket_path: "/tmp/custom-hc.sock" },
    { ...local, machine: "gpu1" },
    {
      id: "remote",
      label: "Remote",
      type: "ssh" as const,
      ssh_destination: "example.com",
      session: "",
      machine: "",
      auto_connect: true,
    },
  ]) {
    expect(() =>
      assertManagedSetupAllowed(herdrSetupGuardForProfile(config, profile)),
    ).toThrow();
  }
  expect(() => herdrSetupGuardForProfile(config, undefined)).toThrow();
  expect(() =>
    assertManagedSetupAllowed(
      herdrSetupGuardForProfile(
        { ...config, hasExplicitSocketPath: true },
        local,
      ),
    ),
  ).toThrow();
});

test("status distinguishes missing from installed hc binaries", async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "herdr-setup-target-"));
  try {
    for (const platform of ["win32", "linux"] as const) {
      const handlers = createHerdrSetupHandlers({
        guard: () => ({}),
        ping: async () => {
          throw new Error("not running");
        },
        bootstrap: {
          platform,
          homeDir,
          pathEnv: homeDir,
        },
      });
      expect(await (await handlers.handleHerdrStatus()).json()).toMatchObject({
        state: "missing",
        can_setup: true,
        verified_version: "0.1.23",
      });
      const binaryPath = join(homeDir, platform === "win32" ? "hc.exe" : "hc");
      writeFileSync(binaryPath, "existing installation");
      expect(await (await handlers.handleHerdrStatus()).json()).toMatchObject({
        state: "installed",
        can_setup: true,
      });
      rmSync(binaryPath);
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test("setup confirmation header is required and rejects concurrent runs", async () => {
  const handlers = createHerdrSetupHandlers({
    ping: async () => ({ version: "0.1.23", protocol: 1 }),
    guard: () => ({}),
  });
  expect(await (await handlers.handleHerdrStatus()).json()).toEqual({
    state: "running",
    version: "0.1.23",
    protocol: 1,
    can_setup: false,
    verified_version: "0.1.23",
  });
  const missingHeader = await handlers.handleHerdrSetup(
    new Request("http://localhost/api/herdr/setup", { method: "POST" }),
  );
  expect(missingHeader.status).toBe(403);
  const ok = await handlers.handleHerdrSetup(
    new Request("http://localhost/api/herdr/setup", {
      method: "POST",
      headers: { "x-thyra-herdr-setup": "1" },
    }),
  );
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({
    ok: true,
    outcome: "already-running",
    version: "0.1.23",
    protocol: 1,
  });
});
