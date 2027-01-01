/** Shared by the bridge's eager binary codec and the lazy terminal decoders. */
export const TERMINAL_RESYNC_RETRY_MS = 2000;

/** A full replacement can require an extra core round trip and a large paint. */
export function terminalReplyWindow(rttMs?: number | null) {
  return Math.max(
    TERMINAL_RESYNC_RETRY_MS,
    Math.min(15_000, 3 * (rttMs ?? 0) + 250),
  );
}
