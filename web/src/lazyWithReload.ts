import { thyraSessionStorage } from "./browserStorage";
import { type ComponentType, createElement, lazy, useState } from "react";

/** Pause before importing a failed chunk again in place. */
export const CHUNK_RETRY_DELAY_MS = 1000;

let leavingPage = false;
let reloading = false;

/**
 * The page is navigating away (the direct path, a sign-out): imports it
 * aborts must not start a reload, which would cancel that navigation.
 */
export function notePageLeaving() {
  leavingPage = true;
}

export function resetLazyReloadForTests() {
  leavingPage = false;
  reloading = false;
}

/** Hidden or offline, a fetch only fails again; wait until it can succeed. */
function whenPageCanLoad(): Promise<void> {
  if (typeof document === "undefined") return Promise.resolve();
  const ready = () =>
    document.visibilityState !== "hidden" && navigator.onLine !== false;
  if (ready()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!ready()) return;
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
      resolve();
    };
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
  });
}

const never = <T>() => new Promise<T>(() => {});

/**
 * Import a lazy chunk, recovering from a failed download.
 *
 * A chunk fails when its file is gone (an older open tab after an update:
 * the restarted server embeds only the new build) or when the link drops
 * mid-download (a slow phone link, iPadOS suspending a backgrounded app).
 * Chromium and Firefox fetch a failed module again, so one retry in place,
 * once the page is visible and online, covers a dropped link. WebKit keeps
 * the failure for the page's lifetime, so there only a reload recovers:
 * each lazy component may reload the page once; other components loading
 * successfully must not reset its guard. A second failure is thrown to the
 * nearest LazyBoundary. An `optional` component (an enhancement the page
 * works without) never reloads: a reload would cost the open terminal more
 * than the missing layer does, so it fails to its boundary at once.
 */
export async function importWithReload<T>(
  componentKey: string,
  factory: () => Promise<T>,
  options: { optional?: boolean } = {},
): Promise<T> {
  const reloadKey = `lazyChunkReload:${componentKey}`;
  let module: T;
  try {
    module = await factory();
  } catch (error) {
    await whenPageCanLoad();
    await new Promise((resolve) => setTimeout(resolve, CHUNK_RETRY_DELAY_MS));
    try {
      module = await factory();
    } catch {
      // Keep the boundary suspended while the page unloads.
      if (leavingPage || reloading) return never();
      if (options.optional) throw error;
      if (thyraSessionStorage.getItem(reloadKey)) throw error;
      // Without a stored guard every reload would fail the same way and loop.
      if (!thyraSessionStorage.setItem(reloadKey, "1")) throw error;
      reloading = true;
      window.location.reload();
      return never();
    }
  }
  thyraSessionStorage.removeItem(reloadKey);
  return module;
}

export function lazyWithReload<C extends ComponentType<any>>(
  componentKey: string,
  factory: () => Promise<{ default: C }>,
  options?: { optional?: boolean },
) {
  return lazy(() => importWithReload(componentKey, factory, options));
}

/** A code-split component that can also be fetched ahead of its first use. */
export type LazyPanel<P extends object> = {
  Component: ComponentType<P>;
  /** Fetch the chunk without rendering; failures stay silent. */
  preload: () => Promise<void>;
  /** Whether Component renders without suspending. */
  isLoaded: () => boolean;
};

/**
 * Like lazyWithReload, for surfaces whose chunk is worth prefetching (idle
 * prefetch, first interaction). A failed prefetch never reloads the page:
 * only a render that needs the chunk falls back to importWithReload. Once
 * loaded, new mounts render the component directly, so a prefetched surface
 * opens in the same commit without a Suspense fallback frame.
 */
export function lazyPanel<P extends object>(
  componentKey: string,
  factory: () => Promise<ComponentType<P>>,
): LazyPanel<P> {
  let component: ComponentType<P> | null = null;
  let prefetching: Promise<void> | null = null;
  const remember = (loaded: ComponentType<P>) => (component = loaded);
  const Lazy = lazy(async () => ({
    default:
      component ?? remember(await importWithReload(componentKey, factory)),
  }));
  function LazyPanelComponent(props: P) {
    // Fixed per mount: switching element types later would remount it.
    const [Loaded] = useState(() => component);
    return Loaded ? createElement(Loaded, props) : createElement(Lazy, props);
  }
  LazyPanelComponent.displayName = `LazyPanel(${componentKey})`;
  return {
    Component: LazyPanelComponent,
    preload: () => {
      if (component) return Promise.resolve();
      prefetching ??= factory().then(
        (loaded) => void remember(loaded),
        () => {
          prefetching = null;
        },
      );
      return prefetching;
    },
    isLoaded: () => component !== null,
  };
}
