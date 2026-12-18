import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { validateSshDestination } from "../bridge/ssh-command";
import { defaultDataFile } from "../config/data-paths";
import { thyraEnv } from "../config/environment";
import { nativeSocketPath } from "../config/server-config";
import type { HerdrCoreTarget } from "../herdr-core/types";
import { defaultHcSocketPath, validateHcSessionName } from "../herdr-core/wire";
import { validateConnectionId } from "./protocol";
import { LEGACY_DEFAULT_CONNECTION_ID } from "./types";

export const CONNECTION_PROFILE_FILE_VERSION = 3;
export const MAX_CONNECTION_PROFILES = 64;
const MAX_PROFILE_FILE_BYTES = 1024 * 1024;
const MAX_LABEL_LENGTH = 80;
const MAX_SOCKET_PATH_LENGTH = 4096;
const MAX_MACHINE_LENGTH = 64;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const MACHINE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export type LocalConnectionProfile = {
  id: string;
  label: string;
  type: "local";
  /** Absolute `herdr-core` socket/pipe path, or `""` to resolve default for `session`. */
  socket_path: string;
  /** Named `herdr-core` session, or `""` for `"default"`. */
  session: string;
  /** Optional remote machine name registered inside the target `herdr-core`. */
  machine: string;
  auto_connect: boolean;
};

export type SshConnectionProfile = {
  id: string;
  label: string;
  type: "ssh";
  /** SSH destination (`user@host` or SSH config alias), connects via `ssh <dest> hc connect`. */
  ssh_destination: string;
  /** Named `herdr-core` session on the remote host, or `""` for `"default"`. */
  session: string;
  /** Optional remote machine name registered inside the target `herdr-core`. */
  machine: string;
  auto_connect: boolean;
};

export type ConnectionProfile = LocalConnectionProfile | SshConnectionProfile;

export type PersistedConnectionRegistry = {
  version: typeof CONNECTION_PROFILE_FILE_VERSION;
  default_connection_id: string;
  profiles: ConnectionProfile[];
};

export type PublicConnectionProfile = ConnectionProfile & {
  read_only: boolean;
};

export function defaultConnectionProfilesPath(): string {
  return thyraEnv("CONNECTIONS_PATH") ?? defaultDataFile("connections.json");
}

function assertPlainObject(
  value: unknown,
  description: string,
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${description} must be an object`);
  }
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  description: string,
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(`${description} has unknown field: ${key}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      throw new Error(`${description} is missing field: ${key}`);
    }
  }
}

function validateLabel(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_LABEL_LENGTH ||
    value.trim() !== value ||
    CONTROL_CHARACTERS.test(value)
  ) {
    throw new Error("connection label is invalid");
  }
  return value;
}

function validateOptionalSocketPath(
  value: unknown,
  field: string,
  platform: string,
): string {
  if (value === undefined || value === "") return "";
  const isWindowsPath =
    typeof value === "string" &&
    (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[.?]\\pipe\\/i.test(value));
  if (
    typeof value !== "string" ||
    value.length > MAX_SOCKET_PATH_LENGTH ||
    CONTROL_CHARACTERS.test(value) ||
    (platform === "win32" ? !isWindowsPath : !isAbsolute(value))
  ) {
    throw new Error(`${field} must be an absolute socket path or empty`);
  }
  const segments = value.split(/[\\/]/);
  if (segments.includes("..")) {
    throw new Error(`${field} must not contain parent traversal`);
  }
  const normalized = platform === "win32" ? win32.normalize(value) : value;
  const nativePath = nativeSocketPath(normalized, platform);
  if (nativePath.length > MAX_SOCKET_PATH_LENGTH) {
    throw new Error(`${field} must be an absolute socket path or empty`);
  }
  return nativePath;
}

function validateOptionalSession(value: unknown): string {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string") {
    throw new Error("session must be a string");
  }
  return validateHcSessionName(value);
}

function validateOptionalMachine(value: unknown): string {
  if (value === undefined || value === "") return "";
  if (
    typeof value !== "string" ||
    value.length > MAX_MACHINE_LENGTH ||
    !MACHINE_NAME_PATTERN.test(value)
  ) {
    throw new Error("machine name is invalid");
  }
  return value;
}

export function validateLocalConnectionProfile(
  value: unknown,
  platform: string = process.platform,
): LocalConnectionProfile {
  assertPlainObject(value, "connection profile");
  assertAllowedKeys(
    value,
    ["id", "label", "type", "auto_connect"],
    ["socket_path", "session", "machine"],
    "connection profile",
  );
  const id = validateConnectionId(value.id);
  if (id === LEGACY_DEFAULT_CONNECTION_ID) {
    throw new Error(`${LEGACY_DEFAULT_CONNECTION_ID} is reserved`);
  }
  if (value.type !== "local") {
    throw new Error("invalid connection profile type");
  }
  if (typeof value.auto_connect !== "boolean") {
    throw new Error("auto_connect must be a boolean");
  }
  return {
    id,
    label: validateLabel(value.label),
    type: "local",
    socket_path: validateOptionalSocketPath(
      value.socket_path,
      "socket_path",
      platform,
    ),
    session: validateOptionalSession(value.session),
    machine: validateOptionalMachine(value.machine),
    auto_connect: value.auto_connect,
  };
}

export function validateSshConnectionProfile(
  value: unknown,
): SshConnectionProfile {
  assertPlainObject(value, "connection profile");
  assertAllowedKeys(
    value,
    ["id", "label", "type", "ssh_destination", "auto_connect"],
    ["session", "machine"],
    "connection profile",
  );
  const id = validateConnectionId(value.id);
  if (id === LEGACY_DEFAULT_CONNECTION_ID) {
    throw new Error(`${LEGACY_DEFAULT_CONNECTION_ID} is reserved`);
  }
  if (value.type !== "ssh") {
    throw new Error("invalid connection profile type");
  }
  if (typeof value.auto_connect !== "boolean") {
    throw new Error("auto_connect must be a boolean");
  }
  return {
    id,
    label: validateLabel(value.label),
    type: "ssh",
    ssh_destination: validateSshDestination(value.ssh_destination),
    session: validateOptionalSession(value.session),
    machine: validateOptionalMachine(value.machine),
    auto_connect: value.auto_connect,
  };
}

export function validateConnectionProfile(
  value: unknown,
  platform: string = process.platform,
): ConnectionProfile {
  assertPlainObject(value, "connection profile");
  if (value.type === "local") {
    return validateLocalConnectionProfile(value, platform);
  }
  if (value.type === "ssh") {
    return validateSshConnectionProfile(value);
  }
  throw new Error("invalid connection profile type");
}

export function validateConnectionRegistry(
  value: unknown,
): PersistedConnectionRegistry {
  assertPlainObject(value, "connection registry");
  assertAllowedKeys(
    value,
    ["version", "default_connection_id", "profiles"],
    [],
    "connection registry",
  );
  if (value.version !== CONNECTION_PROFILE_FILE_VERSION) {
    throw new Error("unsupported connection registry version");
  }
  if (!Array.isArray(value.profiles) || value.profiles.length === 0) {
    throw new Error("connection registry must contain at least one profile");
  }
  if (value.profiles.length > MAX_CONNECTION_PROFILES) {
    throw new Error("connection registry contains too many profiles");
  }
  const profiles = value.profiles.map((profile) =>
    validateConnectionProfile(profile),
  );
  const ids = new Set<string>();
  for (const profile of profiles) {
    if (ids.has(profile.id)) {
      throw new Error(`duplicate connection profile: ${profile.id}`);
    }
    ids.add(profile.id);
  }
  const defaultConnectionId = validateConnectionId(value.default_connection_id);
  if (!ids.has(defaultConnectionId)) {
    throw new Error("default connection profile does not exist");
  }
  return {
    version: CONNECTION_PROFILE_FILE_VERSION,
    default_connection_id: defaultConnectionId,
    profiles,
  };
}

/** Resolve the `herdr-core` wire transport target for any connection profile. */
export function targetForProfile(
  profile:
    | Pick<LocalConnectionProfile, "type" | "socket_path" | "session">
    | Pick<SshConnectionProfile, "type" | "ssh_destination" | "session">,
): HerdrCoreTarget {
  if (profile.type === "ssh") {
    return {
      kind: "ssh",
      sshDestination: profile.ssh_destination,
      ...(profile.session ? { session: profile.session } : {}),
    };
  }
  const socketPath =
    profile.socket_path ||
    defaultHcSocketPath({ session: profile.session || undefined });
  return { kind: "socket", socketPath };
}

function assertNotSymlink(path: string): void {
  if (!existsSync(path)) return;
  if (lstatSync(path).isSymbolicLink()) {
    throw new Error("connection registry path contains a symlink");
  }
}

export type ConnectionProfileStoreOptions = {
  path?: string;
  beforeRename?: (temporaryPath: string, targetPath: string) => void;
};

export class ConnectionProfileStore {
  readonly path: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: ConnectionProfileStoreOptions = {}) {
    this.path = options.path ?? defaultConnectionProfilesPath();
    if (!isAbsolute(this.path)) {
      throw new Error("connection registry path must be absolute");
    }
  }

  load(): PersistedConnectionRegistry | null {
    assertNotSymlink(this.path);
    if (!existsSync(this.path)) return null;
    const parent = dirname(this.path);
    assertNotSymlink(parent);
    const parentStat = lstatSync(parent);
    if (!parentStat.isDirectory()) {
      throw new Error("connection registry parent is not a directory");
    }
    const descriptor = openSync(
      this.path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    let raw: string;
    try {
      const stat = fstatSync(descriptor);
      if (!stat.isFile()) {
        throw new Error("connection registry must be a regular file");
      }
      if (process.platform !== "win32") {
        if ((parentStat.mode & 0o077) !== 0 || (stat.mode & 0o077) !== 0) {
          if (!this.canHardenDefaultPath()) {
            throw new Error(
              "connection registry permissions must be 0700/0600",
            );
          }
          chmodSync(parent, 0o700);
          fchmodSync(descriptor, 0o600);
        }
      }
      if (stat.size > MAX_PROFILE_FILE_BYTES) {
        throw new Error("connection registry is too large");
      }
      const buffer = Buffer.alloc(MAX_PROFILE_FILE_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const count = readSync(
          descriptor,
          buffer,
          bytesRead,
          buffer.length - bytesRead,
          null,
        );
        if (count === 0) break;
        bytesRead += count;
      }
      if (bytesRead > MAX_PROFILE_FILE_BYTES) {
        throw new Error("connection registry is too large");
      }
      raw = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      closeSync(descriptor);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("connection registry is not valid JSON");
    }
    return validateConnectionRegistry(parsed);
  }

  save(registry: PersistedConnectionRegistry): Promise<void> {
    const validated = validateConnectionRegistry(registry);
    const task = this.writeQueue.then(() => this.writeAtomic(validated));
    this.writeQueue = task.catch(() => undefined);
    return task;
  }

  clear(): Promise<void> {
    const task = this.writeQueue.then(() => {
      const parent = dirname(this.path);
      assertNotSymlink(parent);
      if (!existsSync(parent)) {
        if (!existsSync(this.path)) return;
        throw new Error("connection registry parent does not exist");
      }
      const parentStat = lstatSync(parent);
      if (!parentStat.isDirectory()) {
        throw new Error("connection registry parent is not a directory");
      }
      if (process.platform !== "win32" && (parentStat.mode & 0o077) !== 0) {
        if (!this.canHardenDefaultPath()) {
          throw new Error(
            "connection registry parent permissions must be 0700",
          );
        }
        chmodSync(parent, 0o700);
      }
      assertNotSymlink(this.path);
      if (!existsSync(this.path)) return;
      unlinkSync(this.path);
      try {
        const parentFd = openSync(
          parent,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
        try {
          fsyncSync(parentFd);
        } finally {
          closeSync(parentFd);
        }
      } catch {
        // Some filesystems do not support fsync on directories.
      }
    });
    this.writeQueue = task.catch(() => undefined);
    return task;
  }

  private canHardenDefaultPath(): boolean {
    return (
      this.options.path === undefined &&
      thyraEnv("CONNECTIONS_PATH") === undefined
    );
  }

  private writeAtomic(registry: PersistedConnectionRegistry): void {
    const payload = `${JSON.stringify(registry, null, 2)}\n`;
    if (Buffer.byteLength(payload) > MAX_PROFILE_FILE_BYTES) {
      throw new Error("connection registry is too large");
    }
    const parent = dirname(this.path);
    assertNotSymlink(parent);
    const parentExisted = existsSync(parent);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    assertNotSymlink(parent);
    const parentStat = lstatSync(parent);
    if (!parentStat.isDirectory()) {
      throw new Error("connection registry parent is not a directory");
    }
    if (process.platform !== "win32") {
      if (
        parentExisted &&
        (parentStat.mode & 0o077) !== 0 &&
        !this.canHardenDefaultPath()
      ) {
        throw new Error("connection registry parent permissions must be 0700");
      }
      chmodSync(parent, 0o700);
    }
    assertNotSymlink(this.path);
    const temporaryPath = join(
      parent,
      `.connections.json.${process.pid}.${randomUUID()}.tmp`,
    );
    let fd: number | null = null;
    try {
      fd = openSync(
        temporaryPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
        0o600,
      );
      writeFileSync(fd, payload, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      this.options.beforeRename?.(temporaryPath, this.path);
      assertNotSymlink(this.path);
      renameSync(temporaryPath, this.path);
      try {
        chmodSync(this.path, 0o600);
      } catch {
        // Best effort on platforms without POSIX modes.
      }
      try {
        const parentFd = openSync(parent, constants.O_RDONLY);
        try {
          fsyncSync(parentFd);
        } finally {
          closeSync(parentFd);
        }
      } catch {
        // Some filesystems do not support fsync on directories.
      }
    } finally {
      if (fd !== null) closeSync(fd);
      try {
        unlinkSync(temporaryPath);
      } catch {
        // The temp file was renamed or never created.
      }
    }
  }
}

export function publicConnectionProfile(
  profile: ConnectionProfile,
  readOnly = false,
): PublicConnectionProfile {
  if (profile.type === "ssh") {
    return {
      id: profile.id,
      label: profile.label,
      type: "ssh",
      ssh_destination: profile.ssh_destination,
      session: profile.session,
      machine: profile.machine,
      auto_connect: profile.auto_connect,
      read_only: readOnly,
    };
  }
  return {
    id: profile.id,
    label: profile.label,
    type: "local",
    socket_path: profile.socket_path,
    session: profile.session,
    machine: profile.machine,
    auto_connect: profile.auto_connect,
    read_only: readOnly,
  };
}
