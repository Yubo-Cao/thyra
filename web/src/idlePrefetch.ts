type NetworkInformationLike = {
  saveData?: boolean;
  effectiveType?: string;
};

type IdleWindow = Pick<Window, "setTimeout" | "clearTimeout"> & {
  requestIdleCallback?: (
    callback: () => void,
    options?: { timeout: number },
  ) => number;
  cancelIdleCallback?: (handle: number) => void;
};

/**
 * Prefetching spends bandwidth the user did not ask for. Skip it when the
 * browser reports Data Saver or a 2G-class link; browsers without the Network
 * Information API (Safari, Firefox) prefetch.
 */
export function idlePrefetchAllowed(
  connection: NetworkInformationLike | undefined = (
    globalThis.navigator as { connection?: NetworkInformationLike } | undefined
  )?.connection,
) {
  if (!connection) return true;
  if (connection.saveData) return false;
  return !["slow-2g", "2g"].includes(connection.effectiveType ?? "");
}

/**
 * Prefetch only through a service worker. WebKit keeps a module whose
 * download was cut off failed for the page's lifetime, and iPadOS cuts a
 * backgrounded app's downloads; only the worker downloads such a file again
 * before the page sees it. In-app web views (WKWebView, such as Prothyra)
 * have no worker at all, so a prefetch cut off there would break that
 * surface until a reload. Without one, surfaces load when they open.
 */
export function prefetchProtected(
  serviceWorker: Pick<ServiceWorkerContainer, "controller"> | undefined = (
    globalThis.navigator as
      | { serviceWorker?: Pick<ServiceWorkerContainer, "controller"> }
      | undefined
  )?.serviceWorker,
) {
  return !!serviceWorker?.controller;
}

/**
 * How a large optional editor (Monaco, about 750 KiB gzip) may load:
 * prefetched when idle only on a link the browser reports as fast 4G,
 * never under Data Saver or on 2G, and otherwise on first use. Without the
 * Network Information API the speed is unknown, so it waits for first use.
 * Phones get here through the agent view's prompt box only: over a terminal
 * the mobile layout keeps its own textarea composer.
 */
export function richEditorLoadPolicy(
  connection: (NetworkInformationLike & { downlink?: number }) | undefined = (
    globalThis.navigator as
      | { connection?: NetworkInformationLike & { downlink?: number } }
      | undefined
  )?.connection,
): "prefetch" | "on-demand" | "never" {
  if (!idlePrefetchAllowed(connection)) return "never";
  if (
    connection?.effectiveType === "4g" &&
    (connection.downlink ?? 0) >= 5 &&
    !connection.saveData
  )
    return "prefetch";
  return "on-demand";
}

function whenVisible(): Promise<void> {
  if (typeof document === "undefined" || document.visibilityState !== "hidden")
    return Promise.resolve();
  return new Promise((resolve) => {
    const shown = () => {
      if (document.visibilityState === "hidden") return;
      document.removeEventListener("visibilitychange", shown);
      resolve();
    };
    document.addEventListener("visibilitychange", shown);
  });
}

/**
 * Run loaders one at a time, each in its own idle period, so prefetching
 * never competes with terminal output for the main thread or the link.
 * Returns a cancel function.
 */
export function prefetchWhenIdle(
  loaders: readonly (() => Promise<unknown>)[],
  target: IdleWindow = window,
  allowed = () => idlePrefetchAllowed() && prefetchProtected(),
) {
  let cancelled = false;
  let cancelPending = () => {};
  const idle = () =>
    new Promise<void>((resolve) => {
      if (target.requestIdleCallback) {
        const handle = target.requestIdleCallback(resolve, { timeout: 5000 });
        cancelPending = () => target.cancelIdleCallback?.(handle);
      } else {
        const handle = target.setTimeout(resolve, 250);
        cancelPending = () => target.clearTimeout(handle);
      }
    });
  void (async () => {
    for (const load of loaders) {
      await idle();
      // Re-check each time: Data Saver, the link, or the worker can change
      // mid-session.
      if (cancelled || !allowed()) return;
      // A hidden page's downloads are cut off when iPadOS suspends the app,
      // and WebKit then refuses that chunk until a reload: wait to be shown.
      await whenVisible();
      if (cancelled) return;
      await load().catch(() => undefined);
    }
  })();
  return () => {
    cancelled = true;
    cancelPending();
  };
}
