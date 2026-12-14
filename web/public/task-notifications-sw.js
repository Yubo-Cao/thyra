// Thyra's single service worker (scope "/"): offline-capable app shell and
// versioned asset caching for slow links, plus Web Push task notifications.
// Keep one worker at this URL; push subscriptions belong to this registration.
// Nothing here is specific to one build, so a deploy does not replace the
// worker; builds are tracked through /thyra-assets.json instead.

// Bump a version when the stored format or strategy changes; activation
// deletes every other "thyra-" cache.
const SHELL_CACHE = "thyra-shell-v1";
const ASSET_CACHE = "thyra-assets-v1";
// The task notification preferences the page last registered for push, so a
// subscription the browser replaces can be registered again without a page.
const PUSH_CACHE = "thyra-push-v1";
const PUSH_PREFERENCES_KEY = "/__thyra/push-preferences";
const CACHE_PREFIX = "thyra-";
const SHELL_KEY = "/";
const MANIFEST_URL = "/thyra-assets.json";
const MANIFEST_KEY = "/__thyra/asset-manifest";
// A cached shell whose own assets are not all cached waits this long for the
// network before it is used anyway.
const SHELL_NETWORK_TIMEOUT_MS = 4000;
// How long to look for the window a signed-out shell was served to.
const SHELL_CLIENT_ATTEMPTS = 20;
const SHELL_CLIENT_RETRY_MS = 250;
// Cached assets of this many earlier builds survive a new one, so pages still
// running them (open tabs, a stale shell) can lazy-load their chunks.
const PREVIOUS_BUILDS = 2;
// A manifest fetched this recently answers again without a request.
const MANIFEST_REUSE_MS = 30_000;
// Waits before downloading a page's asset again after the link failed.
const ASSET_RETRY_DELAYS_MS = [500, 1500, 4000, 8000];

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, ASSET_CACHE, PUSH_CACHE]);
      for (const name of await caches.keys()) {
        if (name.startsWith(CACHE_PREFIX) && !keep.has(name)) {
          await caches.delete(name);
        }
      }
      await self.clients.claim();
    })(),
  );
});

/** Fingerprinted build output: the server marks it immutable. */
function isAssetPath(pathname) {
  return (
    pathname.startsWith("/assets/") &&
    !pathname.includes("/../") &&
    !pathname.includes("//")
  );
}

function isShellNavigation(request, url) {
  return (
    request.mode === "navigate" &&
    (url.pathname === "/" || url.pathname === "/index.html")
  );
}

/** Only a successful same-origin HTML app document may become the shell. */
function isCacheableShell(response) {
  return (
    response.status === 200 &&
    response.type === "basic" &&
    !response.redirected &&
    (response.headers.get("content-type") ?? "").startsWith("text/html")
  );
}

/** Only immutable, successful, non-HTML asset responses are cached. */
function isCacheableAsset(response) {
  return (
    response.status === 200 &&
    response.type === "basic" &&
    !response.redirected &&
    !(response.headers.get("content-type") ?? "").startsWith("text/html") &&
    (response.headers.get("cache-control") ?? "").includes("immutable")
  );
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // Queries carry login tokens and other one-off state; leave them alone.
  if (url.origin !== self.location.origin || url.search) return;
  if (isShellNavigation(request, url)) {
    event.respondWith(shellResponse(event, fetch(request)));
    return;
  }
  if (isAssetPath(url.pathname) && !request.headers.has("range")) {
    event.respondWith(assetResponse(event, request));
  }
});

/** A response that says this browser may not have the app (any more). */
function endsSession(response) {
  return (
    response.type === "opaqueredirect" ||
    response.redirected ||
    response.status === 401 ||
    response.status === 403
  );
}

/** Fingerprinted files the shell document itself loads (entry, styles). */
function shellAssets(html) {
  const paths = new Set();
  for (const match of html.matchAll(/\b(?:src|href)="(\/assets\/[^"?#]+)"/g)) {
    if (isAssetPath(match[1])) paths.add(match[1]);
  }
  return [...paths];
}

/** Whether a cached shell can start without the network. */
async function shellStartsOffline(cached) {
  try {
    const paths = shellAssets(await cached.clone().text());
    if (!paths.length) return false;
    const assets = await caches.open(ASSET_CACHE);
    for (const path of paths) {
      const url = new URL(path, self.location.origin).href;
      if (!(await assets.match(url, { ignoreVary: true }))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Stale while revalidate: the cached shell answers at once, so a repeat
 * visit never waits for the network to start, and the network's answer
 * replaces it for the next load. A build deployed in between therefore
 * starts on the load after this one, or sooner through the reload the
 * running page offers when the bridge reports another build (it stores that
 * shell first, see prepareUpdate).
 *
 * That needs the cached shell's own files in the asset cache: the server may
 * no longer have an older build's. Without them, and without a cached shell,
 * the network answers first as it would without a worker.
 *
 * A sign-in redirect or a refusal cannot reach a page that already has the
 * cached shell, so the shell is dropped and the page sent to the network.
 */
async function shellResponse(event, network) {
  const cache = await caches.open(SHELL_CACHE).catch(() => undefined);
  const cached = await cache?.match(SHELL_KEY).catch(() => undefined);
  const stored = network.then((response) =>
    isCacheableShell(response) ? storeShell(response.clone()) : null,
  );
  if (!cached || !(await shellStartsOffline(cached))) {
    event.waitUntil(stored.catch(() => {}));
    return cached ? networkOrCachedShell(network, cached) : network;
  }
  event.waitUntil(
    stored
      .then(() => network)
      .then((response) =>
        endsSession(response)
          ? leaveCachedShell(cache, event.resultingClientId)
          : null,
      )
      // Offline or a failing server: the cached shell stands.
      .catch(() => {}),
  );
  return cached;
}

/** The network's answer, or the cached shell when it fails or is slow. */
function networkOrCachedShell(network, cached) {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (response) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(response);
    };
    const timer = setTimeout(() => settle(cached), SHELL_NETWORK_TIMEOUT_MS);
    network.then(settle, () => settle(cached));
  });
}

/**
 * Forget the cached shell and load the page from the network, which follows
 * the redirect (to sign in, or to wherever the app moved). The window may
 * not exist yet when the network has answered, so it is looked up for a few
 * seconds; a window that cannot be found or navigated gets the network's
 * answer on its next load.
 */
async function leaveCachedShell(cache, clientId) {
  await cache.delete(SHELL_KEY);
  if (!clientId || !self.clients.get) return;
  for (let attempt = 0; attempt < SHELL_CLIENT_ATTEMPTS; attempt++) {
    const client = await self.clients.get(clientId);
    if (client) {
      if (client.navigate) await client.navigate(client.url).catch(() => {});
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, SHELL_CLIENT_RETRY_MS));
  }
}

/**
 * Asset downloads in flight by URL (a promise that settles once the file is
 * cached or refused), so a page request and precaching never fetch the same
 * file twice.
 */
const downloads = new Map();

function track(url, stored) {
  const settled = stored
    .catch(() => {})
    .finally(() => {
      if (downloads.get(url) === settled) downloads.delete(url);
    });
  downloads.set(url, settled);
  return settled;
}

/** Cache first: a fingerprinted URL never changes content. */
async function assetResponse(event, request) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(request.url, { ignoreVary: true });
  if (cached) return cached;
  const pending = downloads.get(request.url);
  if (pending) {
    await pending;
    const joined = await cache.match(request.url, { ignoreVary: true });
    if (joined) return joined;
  }
  const network = downloadAsset(request);
  // One copy goes to the page, the other into the cache.
  event.waitUntil(
    track(
      request.url,
      network.then((download) =>
        download.cacheable
          ? cache.put(request.url, download.response())
          : undefined,
      ),
    ),
  );
  return network.then((download) => download.response());
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Download an asset whole, again after a dropped connection or a 5xx. WebKit
 * never fetches a module script again once it failed in a page, so a single
 * cut-off chunk on a slow or suspended link (iPadOS backgrounding the app)
 * would break that part of the page until a reload. The page sees one
 * request that succeeds late instead. A 404 is final: the file is gone.
 */
async function downloadAsset(request) {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= ASSET_RETRY_DELAYS_MS.length;
    try {
      const response = await fetch(request);
      if (response.status >= 500 && !last) throw new Error("server error");
      const cacheable = isCacheableAsset(response);
      // Read to the end here, so a body cut off midway is retried too.
      const body = await response.arrayBuffer();
      const headers = new Headers(response.headers);
      // The body is already decoded.
      headers.delete("content-encoding");
      headers.delete("content-length");
      const init = {
        status: response.status,
        statusText: response.statusText,
        headers,
      };
      return { cacheable, response: () => new Response(body, init) };
    } catch (error) {
      // The page left or gave up: nobody waits for this file any more.
      if (last || request.signal?.aborted) throw error;
    }
    await wait(ASSET_RETRY_DELAYS_MS[attempt]);
  }
}

async function storeShell(response) {
  const cache = await caches.open(SHELL_CACHE);
  const previous = await cache.match(SHELL_KEY);
  const [text, previousText] = await Promise.all([
    response.clone().text(),
    previous ? previous.text() : null,
  ]);
  await cache.put(SHELL_KEY, response);
  if (text !== previousText || !(await cache.match(MANIFEST_KEY))) {
    await syncBuild(true);
  }
}

function isBuild(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.version === "string" &&
    Array.isArray(value.assets) &&
    value.assets.every((path) => typeof path === "string" && isAssetPath(path))
  );
}

function isAssetManifest(value) {
  return (
    isBuild(value) &&
    (value.precache === undefined ||
      (Array.isArray(value.precache) &&
        value.precache.every(
          (path) => typeof path === "string" && isAssetPath(path),
        )))
  );
}

let recentManifest = null;

/**
 * Fetch the server's build manifest and, when the build changed, drop cached
 * assets that neither it nor the previous few builds use. Keeping earlier
 * builds lets pages started from them (a stale shell, a tab left open across
 * a deploy) finish loading; the server also keeps their files.
 */
async function syncBuild(fresh = false) {
  if (
    !fresh &&
    recentManifest &&
    Date.now() - recentManifest.at < MANIFEST_REUSE_MS
  ) {
    return recentManifest.manifest;
  }
  const response = await fetch(MANIFEST_URL, {
    cache: "no-cache",
    credentials: "same-origin",
  });
  if (!response.ok || response.redirected) return null;
  const manifest = await response.json().catch(() => null);
  if (!isAssetManifest(manifest)) return null;
  recentManifest = { at: Date.now(), manifest };
  const shell = await caches.open(SHELL_CACHE);
  const stored = await shell
    .match(MANIFEST_KEY)
    .then((entry) => entry?.json())
    .catch(() => null);
  const current = isBuild(stored?.current) ? stored.current : null;
  if (current?.version === manifest.version) return manifest;
  const previous = [
    current,
    ...(Array.isArray(stored?.previous) ? stored.previous : []),
  ]
    .filter((build) => isBuild(build) && build.version !== manifest.version)
    .slice(0, PREVIOUS_BUILDS)
    .map(({ version, assets }) => ({ version, assets }));
  const keep = new Set(manifest.assets);
  for (const build of previous) {
    for (const path of build.assets) keep.add(path);
  }
  const assets = await caches.open(ASSET_CACHE);
  for (const request of await assets.keys()) {
    if (!keep.has(new URL(request.url).pathname)) await assets.delete(request);
  }
  await shell.put(
    MANIFEST_KEY,
    new Response(
      JSON.stringify({
        current: { version: manifest.version, assets: manifest.assets },
        previous,
      }),
      { headers: { "content-type": "application/json" } },
    ),
  );
  return manifest;
}

/**
 * Download the build's app shell (entry and terminal chunks, core font
 * slices) that is not cached yet, one file at a time. Anything the page
 * already loaded comes from the HTTP cache, not the network.
 */
async function precacheBuild(manifest) {
  const assets = await caches.open(ASSET_CACHE);
  for (const path of manifest.precache ?? []) {
    const url = new URL(path, self.location.origin).href;
    if (await assets.match(url, { ignoreVary: true })) continue;
    const pending = downloads.get(url);
    if (pending) {
      await pending;
      continue;
    }
    let stored = false;
    await track(
      url,
      fetch(url, { cache: "force-cache", credentials: "same-origin" }).then(
        (response) => {
          if (!isCacheableAsset(response)) return undefined;
          stored = true;
          return assets.put(url, response);
        },
      ),
    );
    // Offline or refused: stop; the next load caches what it uses.
    if (!stored) return;
  }
}

async function syncAndPrecache() {
  const manifest = await syncBuild();
  if (manifest) await precacheBuild(manifest);
}

/**
 * A newer build is deployed while an older page runs: store its shell, so
 * the reload the page offers starts it (the cached shell answers that
 * navigation), then prepare its app shell in the background.
 */
async function prepareUpdate() {
  try {
    const response = await fetch(SHELL_KEY, {
      cache: "no-cache",
      credentials: "same-origin",
      redirect: "manual",
      headers: { accept: "text/html" },
    });
    if (isCacheableShell(response)) await storeShell(response);
  } catch {
    // The reload fetches the shell itself.
  }
  await syncAndPrecache();
}

// Copy from the HTTP cache without touching the network.
const FROM_HTTP_CACHE = {
  cache: "only-if-cached",
  mode: "same-origin",
  credentials: "same-origin",
};
// The HTTP cache first, the network only when it has no copy.
const PREFER_HTTP_CACHE = { cache: "force-cache", credentials: "same-origin" };

/**
 * The page loaded these assets before this worker controlled it; copy them
 * from the HTTP cache so the next visit is served locally. WebKit can miss a
 * file it has just loaded (or refuse `only-if-cached`); since the page uses
 * the file, it is then fetched through the HTTP cache instead.
 */
async function primeCache(urls) {
  const assets = await caches.open(ASSET_CACHE);
  for (const href of urls) {
    let url;
    try {
      url = new URL(href, self.location.origin);
    } catch {
      continue;
    }
    if (
      url.origin !== self.location.origin ||
      url.search ||
      !isAssetPath(url.pathname) ||
      (await assets.match(url.href, { ignoreVary: true }))
    ) {
      continue;
    }
    if (downloads.has(url.href)) continue;
    await track(
      url.href,
      fetch(url.href, FROM_HTTP_CACHE)
        .catch(() => null)
        .then((copy) =>
          copy && isCacheableAsset(copy)
            ? copy
            : fetch(url.href, PREFER_HTTP_CACHE),
        )
        .then((response) =>
          isCacheableAsset(response)
            ? assets.put(url.href, response)
            : undefined,
        ),
    );
  }
  const shell = await caches.open(SHELL_CACHE);
  if (!(await shell.match(SHELL_KEY))) {
    try {
      const response = await fetch(SHELL_KEY, {
        ...FROM_HTTP_CACHE,
        redirect: "manual",
      });
      if (isCacheableShell(response)) await storeShell(response);
    } catch {
      // The next navigation stores the shell.
    }
  }
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (event.origin && event.origin !== self.location.origin) return;
  if (data?.type === "thyra:prime-cache" && Array.isArray(data.urls)) {
    event.waitUntil(
      primeCache(
        data.urls.filter((url) => typeof url === "string").slice(0, 500),
      )
        .then(() => (data.precache === true ? syncAndPrecache() : null))
        .catch(() => {}),
    );
  } else if (data?.type === "thyra:prepare-update") {
    event.waitUntil(prepareUpdate().catch(() => {}));
  }
});

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let message;
      try {
        message = event.data?.json();
      } catch {
        /* Show a visible fallback for invalid payloads. */
      }
      const target = message?.target;
      const valid =
        target &&
        typeof target.connectionId === "string" &&
        target.connectionId &&
        Number.isSafeInteger(target.runtimeGeneration) &&
        target.runtimeGeneration >= 0 &&
        typeof target.workspaceId === "string" &&
        target.workspaceId &&
        typeof target.paneId === "string" &&
        target.paneId;
      await self.registration.showNotification(
        typeof message?.title === "string"
          ? message.title
          : "Thyra agent update",
        {
          ...TASK_NOTIFICATION_LOOK,
          body:
            typeof message?.body === "string"
              ? message.body
              : "Open Thyra to check your agents.",
          tag: typeof message?.tag === "string" ? message.tag : "thyra-task",
          timestamp: Date.now(),
          data:
            message?.inbox === true
              ? { type: "thyra:open-inbox", launchOrigin: message.launchOrigin }
              : valid
                ? {
                    type: "thyra:task-notification-activate",
                    target,
                    ...(typeof message.launchOrigin === "string"
                      ? { launchOrigin: message.launchOrigin }
                      : {}),
                  }
                : null,
        },
      );
    })(),
  );
});

// Keep in sync with TASK_NOTIFICATION_LOOK in taskNotifications.ts. A repeat
// alert for the same pane replaces the old one and still sounds (renotify).
const TASK_NOTIFICATION_LOOK = {
  icon: "/thyra-icon-192.png",
  badge: "/thyra-badge-96.png",
  renotify: true,
};

async function pushRequest(method, body) {
  const response = await fetch("/api/notifications/push", {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-Thyra-Push": "1" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`push registration ${response.status}`);
  return response.json();
}

function base64UrlBytes(value) {
  return Uint8Array.from(
    self.atob(value.replace(/-/g, "+").replace(/_/g, "/")),
    (char) => char.charCodeAt(0),
  );
}

// Browsers rotate or expire subscriptions on their own; register the new one
// so background delivery survives without the page being opened.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const stored = await caches
        .open(PUSH_CACHE)
        .then((cache) => cache.match(PUSH_PREFERENCES_KEY))
        .then((response) => response?.json())
        .catch(() => undefined);
      if (
        typeof stored?.completed !== "boolean" ||
        typeof stored?.blocked !== "boolean"
      )
        return;
      const old = event.oldSubscription;
      if (old?.endpoint)
        await pushRequest("DELETE", { endpoint: old.endpoint }).catch(() => {});
      let subscription =
        event.newSubscription ??
        (await self.registration.pushManager.getSubscription());
      if (!subscription) {
        const config = await pushRequest("GET");
        if (!config.available || !config.publicKey) return;
        subscription = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: base64UrlBytes(config.publicKey),
        });
      }
      await pushRequest("POST", {
        subscription: subscription.toJSON(),
        preferences: {
          completed: stored.completed,
          blocked: stored.blocked,
        },
      });
    })().catch(() => {}),
  );
});

function isAppPath(url) {
  return url.pathname === "/" || url.pathname === "/index.html";
}

/** The installed app's origin when the push says the page moved off it. */
function launchOriginOf(data) {
  try {
    const url = new URL(data.launchOrigin);
    if (url.protocol === "https:" && url.origin === data.launchOrigin)
      return url.origin;
  } catch {
    /* Fall back to this worker's origin. */
  }
  return self.location.origin;
}

// Bring the existing Thyra window forward and switch it to the pane; open a
// window only when none is left. Other origins' windows are out of reach, so
// the server keeps one subscription per device: the origin the page lives on.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  const inbox = data?.type === "thyra:open-inbox";
  if (!inbox && data?.type !== "thyra:task-notification-activate") return;
  event.waitUntil(
    (async () => {
      const deepLink = (origin) => {
        const url = new URL("/", origin);
        url.hash = inbox
          ? "thyra-inbox"
          : "thyra-task=" + encodeURIComponent(JSON.stringify(data.target));
        return url.href;
      };
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const rank = (client) =>
        (client.focused ? 2 : 0) +
        (client.visibilityState === "visible" ? 1 : 0);
      // matchAll lists the most recently focused first; keep that order on ties.
      const appWindows = windows
        .filter((client) => new URL(client.url).origin === self.location.origin)
        .map((client, index) => ({ client, index }))
        .sort((a, b) => rank(b.client) - rank(a.client) || a.index - b.index)
        .map(({ client }) => client);
      for (let client of appWindows) {
        try {
          if (!isAppPath(new URL(client.url))) {
            // Settings and other pages do not switch panes; load the app there.
            if (!client.navigate) continue;
            client =
              (await client.navigate(deepLink(self.location.origin))) ?? client;
            await client.focus().catch(() => {});
            return;
          }
          await client.focus().catch(() => {});
          client.postMessage(data);
          return;
        } catch {
          // A window can close or refuse navigation between discovery and activation.
        }
      }
      // An origin with an installed app opens it in the app window; the direct
      // path then carries the deep link to the tailnet origin.
      await self.clients.openWindow(deepLink(launchOriginOf(data)));
    })(),
  );
});
