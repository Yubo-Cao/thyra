import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { dataRoot } from "../config/data-paths";
import { powershellSingleQuotedString } from "../utils/powershell";
import pinnedRelease from "./herdr-release.json";

/**
 * Thyra only installs this exact herdr-core build. `herdr-release.json` is the
 * one pin shared with the release installers, which download it as a release
 * asset. `bun scripts/pin-herdr.ts` records the SHA-256 of each archive.
 */
export const VERIFIED_HERDR_VERSION: string = pinnedRelease.version;

export type HerdrReleaseTarget = keyof typeof pinnedRelease.sha256;

export function resolveHerdrReleaseTarget(
  platform: string,
  arch: string,
): HerdrReleaseTarget | null {
  if (arch !== "x64" && arch !== "arm64") return null;
  // There is no native Windows ARM64 build; the x86_64 one runs emulated.
  if (platform === "win32") return "windows-x86_64";
  const cpu = arch === "x64" ? "x86_64" : "aarch64";
  if (platform === "linux") return `linux-${cpu}`;
  if (platform === "darwin") return `macos-${cpu}`;
  return null;
}

export function herdrReleaseUrl(target: HerdrReleaseTarget): string {
  const extension = target.startsWith("windows") ? "zip" : "tar.gz";
  return `https://github.com/${pinnedRelease.repository}/releases/download/${pinnedRelease.tag}/herdr-core-${target}.${extension}`;
}

/** Where Thyra and its installers put herdr-core. */
export function herdrManagedBinaryPath(
  homeDir: string,
  platform: string = process.platform,
  appDataDir?: string,
): string {
  return platform === "win32"
    ? join(
        dataRoot(homeDir, platform, appDataDir),
        "herdr",
        pinnedRelease.tag,
        "herdr-core.exe",
      )
    : join(homeDir, ".local", "bin", "herdr-core");
}

/**
 * What the Unix installers read to tell a build they may upgrade or remove
 * from one the user installed: the binary's digest, then the archive's.
 */
export function installerRecordPath(homeDir: string): string {
  return join(dataRoot(homeDir, "linux"), "installer-core.sha256");
}

export interface InstallHerdrDeps {
  platform?: string;
  arch?: string;
  homeDir?: string;
  appDataDir?: string;
  download?: (url: string) => Promise<Uint8Array>;
  /** Test-only override; production installs always use the pin. */
  expectedSha256?: string;
}

async function defaultDownload(url: string): Promise<Uint8Array> {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(300_000),
  });
  if (!response.ok) {
    throw new Error(`herdr-core download failed: HTTP ${response.status}`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Download the pinned herdr-core, verify it, and return the binary path. */
export async function installVerifiedHerdr(
  deps: InstallHerdrDeps = {},
): Promise<string> {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const homeDir = deps.homeDir ?? homedir();
  const target = resolveHerdrReleaseTarget(platform, arch);
  if (!target) {
    throw new Error(
      `no herdr-core ${VERIFIED_HERDR_VERSION} release for ${platform}-${arch}`,
    );
  }
  const binaryPath = herdrManagedBinaryPath(homeDir, platform, deps.appDataDir);
  if (existsSync(binaryPath)) return binaryPath;

  const archive = await (deps.download ?? defaultDownload)(
    herdrReleaseUrl(target),
  );
  const expected = deps.expectedSha256 ?? pinnedRelease.sha256[target];
  if (sha256(archive) !== expected) {
    throw new Error(
      "the downloaded herdr-core does not match its pinned checksum",
    );
  }
  const windows = platform === "win32";
  // Windows: herdr\<tag>\herdr-core.exe, published as a whole directory.
  const root = join(binaryPath, windows ? "../.." : "..");
  const staging = join(root, `.herdr-core-${process.pid}`);
  mkdirSync(staging, { recursive: true });
  try {
    const archivePath = join(staging, windows ? "core.zip" : "core.tar.gz");
    const contents = join(staging, "contents");
    mkdirSync(contents);
    writeFileSync(archivePath, archive);
    const extraction = Bun.spawnSync(
      windows
        ? [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Expand-Archive -LiteralPath ${powershellSingleQuotedString(archivePath)} -DestinationPath ${powershellSingleQuotedString(contents)} -Force`,
          ]
        : ["tar", "-xzf", archivePath, "-C", contents, "herdr-core"],
    );
    const binary = join(contents, windows ? "herdr-core.exe" : "herdr-core");
    if (extraction.exitCode !== 0 || !existsSync(binary)) {
      throw new Error("could not unpack the downloaded herdr-core");
    }
    if (windows) {
      renameSync(contents, join(binaryPath, ".."));
      return binaryPath;
    }
    chmodSync(binary, 0o755);
    const digest = sha256(new Uint8Array(await Bun.file(binary).arrayBuffer()));
    renameSync(binary, binaryPath);
    const record = installerRecordPath(homeDir);
    mkdirSync(join(record, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(record, `${digest}\n${expected}\n`);
    const link = join(root, "hc");
    // Some systems ship another `hc`; leave whatever is there.
    if (!Bun.which("hc") && !existsSync(link)) symlinkSync("herdr-core", link);
    return binaryPath;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
