import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONNECTION_PROFILE_FILE_VERSION,
  ConnectionProfileStore,
  type PersistedConnectionRegistry,
  publicConnectionProfile,
  validateConnectionRegistry,
  validateLocalConnectionProfile,
  validateSshConnectionProfile,
} from "./profiles";

const roots: string[] = [];
function tempRoot() {
  const root = join(tmpdir(), `thyra-profiles-${crypto.randomUUID()}`);
  roots.push(root);
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o755);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function localSocketPath(id: string): string {
  const name = `${id}.sock`;
  return process.platform === "win32"
    ? `\\\\.\\pipe\\thyra-test-${name}`
    : `/tmp/${name}`;
}

function local(id = "alpha") {
  return {
    id,
    label: id === "alpha" ? "Alpha" : "Beta",
    type: "local" as const,
    socket_path: localSocketPath(id),
    session: "",
    machine: "",
    auto_connect: true,
  };
}

function ssh(id = "remote") {
  return {
    id,
    label: "Remote",
    type: "ssh" as const,
    ssh_destination: "operator@dev-box",
    session: "work",
    machine: "",
    auto_connect: false,
  };
}

function registry(): PersistedConnectionRegistry {
  return {
    version: CONNECTION_PROFILE_FILE_VERSION,
    default_connection_id: "alpha",
    profiles: [local("alpha")],
  };
}

describe("connection profile validation", () => {
  test("accepts the bounded versioned local schema", () => {
    expect(validateConnectionRegistry(registry())).toEqual(registry());
  });

  test("normalizes Windows local profiles to native named pipes", () => {
    const windowsProfile = {
      ...local(),
      socket_path: String.raw`C:\Users\tester\AppData\Roaming\herdr-core\herdr-core.sock`,
    };

    expect(validateLocalConnectionProfile(windowsProfile, "win32")).toEqual({
      ...windowsProfile,
      socket_path: String.raw`\\.\pipe\C:\Users\tester\AppData\Roaming\herdr-core\herdr-core.sock`,
    });
  });

  test("accepts empty socket_path for default local hc socket", () => {
    const def = { ...local(), socket_path: "" };
    expect(validateLocalConnectionProfile(def)).toEqual(def);
  });

  test("rejects unsupported versions, duplicates, and missing defaults", () => {
    expect(() =>
      validateConnectionRegistry({ ...registry(), version: 2 }),
    ).toThrow("unsupported connection registry version");
    expect(() =>
      validateConnectionRegistry({ ...registry(), version: 1 }),
    ).toThrow("unsupported connection registry version");
    expect(() =>
      validateConnectionRegistry({
        ...registry(),
        profiles: [local("alpha"), local("alpha")],
      }),
    ).toThrow("duplicate connection profile");
    expect(() =>
      validateConnectionRegistry({
        ...registry(),
        default_connection_id: "missing",
      }),
    ).toThrow("default connection profile does not exist");
  });

  test("accepts mixed local + SSH profiles in version 3", () => {
    const mixed: PersistedConnectionRegistry = {
      version: CONNECTION_PROFILE_FILE_VERSION,
      default_connection_id: "remote",
      profiles: [local("alpha"), ssh()],
    };
    expect(validateConnectionRegistry(mixed)).toEqual(mixed);
    expect(publicConnectionProfile(ssh(), false)).toEqual({
      ...ssh(),
      read_only: false,
    });
  });

  test("validates strict SSH destinations, session/machine names, and exact fields", () => {
    expect(validateSshConnectionProfile(ssh())).toEqual(ssh());
    for (const ssh_destination of [
      "-oProxyCommand=touch",
      "host name",
      "ssh://host",
      "host:2222",
      "user@@host",
      "user@host/path",
      "user@host=bad",
      "user@host,bad",
      "",
      "a".repeat(321),
    ]) {
      expect(() =>
        validateSshConnectionProfile({ ...ssh(), ssh_destination }),
      ).toThrow("OpenSSH alias");
    }
    for (const session of ["../bad", "a/b", "has space", "a".repeat(65)]) {
      expect(() => validateSshConnectionProfile({ ...ssh(), session })).toThrow(
        "session name is invalid",
      );
    }
    for (const forbidden of [
      "password",
      "passphrase",
      "private_key",
      "identity_file",
      "command",
      "options",
      "port",
      "socket_path",
      "control_socket_path",
    ]) {
      expect(() =>
        validateSshConnectionProfile({ ...ssh(), [forbidden]: "secret" }),
      ).toThrow(`unknown field: ${forbidden}`);
    }
  });

  test("rejects reserved IDs, control characters, relative/traversal paths, and unknown fields", () => {
    expect(() =>
      validateLocalConnectionProfile({
        ...local("alpha"),
        id: "legacy-default",
      }),
    ).toThrow("reserved");
    expect(() =>
      validateLocalConnectionProfile({ ...local(), label: "bad\nlabel" }),
    ).toThrow("label is invalid");
    expect(() =>
      validateLocalConnectionProfile({
        ...local(),
        socket_path: "relative.sock",
      }),
    ).toThrow("absolute socket path");
    expect(() =>
      validateLocalConnectionProfile({
        ...local(),
        socket_path:
          process.platform === "win32"
            ? "C:\\tmp\\..\\secret.sock"
            : "/tmp/../secret.sock",
      }),
    ).toThrow("parent traversal");
    expect(() =>
      validateLocalConnectionProfile({ ...local(), command: "ssh evil" }),
    ).toThrow("unknown field");
  });
});

describe("connection profile persistence", () => {
  test("atomically writes mode 0600 under a mode 0700 directory", async () => {
    const path = join(tempRoot(), "private", "connections.json");
    const store = new ConnectionProfileStore({ path });
    await store.save(registry());
    expect(store.load()).toEqual(registry());
    if (process.platform !== "win32") {
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      expect(lstatSync(join(path, "..")).mode & 0o777).toBe(0o700);
    }
  });

  test("failed replacement preserves the previous complete file", async () => {
    const path = join(tempRoot(), "private", "connections.json");
    const initial = new ConnectionProfileStore({ path });
    await initial.save(registry());
    const before = readFileSync(path, "utf8");
    const failing = new ConnectionProfileStore({
      path,
      beforeRename() {
        throw new Error("simulated persistence failure");
      },
    });
    await expect(
      failing.save({
        version: CONNECTION_PROFILE_FILE_VERSION,
        default_connection_id: "beta",
        profiles: [local("beta")],
      }),
    ).rejects.toThrow("simulated persistence failure");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(initial.load()).toEqual(registry());
  });

  test("rejects oversized registries before parsing", () => {
    const parent = join(tempRoot(), "private");
    mkdirSync(parent, { mode: 0o700 });
    const path = join(parent, "connections.json");
    writeFileSync(path, "x".repeat(1024 * 1024 + 1), { mode: 0o600 });
    expect(() => new ConnectionProfileStore({ path }).load()).toThrow(
      "too large",
    );
  });

  test("rejects insecure override permissions without changing them", async () => {
    if (process.platform === "win32") return;
    const root = tempRoot();
    const path = join(root, "connections.json");
    writeFileSync(path, JSON.stringify(registry()));
    chmodSync(path, 0o644);
    expect(() => new ConnectionProfileStore({ path }).load()).toThrow(
      "permissions must be 0700/0600",
    );
    expect(lstatSync(path).mode & 0o777).toBe(0o644);

    await expect(
      new ConnectionProfileStore({ path }).save(registry()),
    ).rejects.toThrow("parent permissions must be 0700");
  });

  test("does not chmod or write through an existing shared parent", async () => {
    if (process.platform === "win32") return;
    const root = tempRoot();
    expect(lstatSync(root).mode & 0o077).not.toBe(0);
    await expect(
      new ConnectionProfileStore({
        path: join(root, "connections.json"),
      }).save(registry()),
    ).rejects.toThrow("parent permissions must be 0700");
    expect(lstatSync(root).mode & 0o077).not.toBe(0);
  });

  test("never follows a symlink at the registry or parent", async () => {
    const root = tempRoot();
    const real = join(root, "real.json");
    writeFileSync(real, JSON.stringify(registry()));
    const linkedFile = join(root, "linked.json");
    symlinkSync(real, linkedFile);
    expect(() =>
      new ConnectionProfileStore({ path: linkedFile }).load(),
    ).toThrow("symlink");

    const realDir = join(root, "real-dir");
    mkdirSync(realDir);
    const linkedDir = join(root, "linked-dir");
    symlinkSync(realDir, linkedDir);
    await expect(
      new ConnectionProfileStore({
        path: join(linkedDir, "connections.json"),
      }).save(registry()),
    ).rejects.toThrow("symlink");

    const clearTarget = join(realDir, "connections.json");
    writeFileSync(clearTarget, JSON.stringify(registry()), { mode: 0o600 });
    await expect(
      new ConnectionProfileStore({
        path: join(linkedDir, "connections.json"),
      }).clear(),
    ).rejects.toThrow("symlink");
    expect(existsSync(clearTarget)).toBeTrue();
  });
});
