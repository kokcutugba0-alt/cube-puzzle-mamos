// Self-healing backup & rate-limit shield Service Worker.
// Keeps normal live dev/prod code untouched while automatically serving the
// cached original backup game whenever Rate exceeded (429), 5xx, timeout, or
// offline failures occur on navigation.

const BACKUP_CACHE = "cube-puzzle-backup-v5";
const ASSET_CACHE = "cube-puzzle-assets-v1";

const BACKUP_FILES = [
  "./backup-app.html",
  "./assets/backup/app.css?v=4",
  "./assets/backup/app.js?v=4",
  "./assets/backup/cosmic_space_stars_clean_1795178490346-BI2HMrE_.jpg",
  "./assets/backup/menu_exact_bg_1795112282538-2aijCblE.jpg",
  "./icon.jpg",
  "./manifest.json",
];

let warmingPromise = null;

function warmBackupCacheSequential() {
  if (warmingPromise) return warmingPromise;
  warmingPromise = (async () => {
    try {
      const cache = await caches.open(BACKUP_CACHE);
      for (const relUrl of BACKUP_FILES) {
        const absUrl = new URL(relUrl, self.registration.scope).href;
        const existing = await cache.match(absUrl);
        if (existing && existing.ok) continue;
        try {
          const res = await fetch(absUrl, { cache: "no-cache" });
          if (res && res.ok) {
            await cache.put(absUrl, res.clone());
          }
        } catch (_) {
          // Skip transient errors during background warm-up.
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    } catch (_) {
      // CacheStorage unavailable.
    } finally {
      warmingPromise = null;
    }
  })();
  return warmingPromise;
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(BACKUP_CACHE)
      .then(async (cache) => {
        try {
          const backupUrl = new URL("./backup-app.html", self.registration.scope).href;
          const res = await fetch(backupUrl, { cache: "no-cache" });
          if (res && res.ok) await cache.put(backupUrl, res.clone());
        } catch (_) {}
      })
      .catch(() => {})
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== BACKUP_CACHE && k !== ASSET_CACHE)
          .map((k) => caches.delete(k).catch(() => {}))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "WARM_BACKUP") {
    event.waitUntil(warmBackupCacheSequential());
  }
});

async function getBackupHtmlResponse() {
  const backupUrl = new URL("./backup-app.html", self.registration.scope).href;
  const cache = await caches.open(BACKUP_CACHE);
  const cached = await cache.match(backupUrl);
  if (cached) {
    const body = await cached.clone().text();
    return new Response(body, {
      status: 200,
      statusText: "OK",
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  const fresh = await fetch(backupUrl, { cache: "no-store" });
  if (fresh && fresh.ok) {
    cache.put(backupUrl, fresh.clone()).catch(() => {});
    return fresh;
  }
  throw new Error("Backup unavailable");
}

function isStaticCacheable(url) {
  const p = url.pathname;
  return (
    p.endsWith("/backup-app.html") ||
    p.startsWith("/assets/") ||
    p.startsWith("/sounds/") ||
    p === "/icon.jpg" ||
    p === "/manifest.json"
  );
}

function isDevModuleRequest(url) {
  const p = url.pathname;
  return (
    p.startsWith("/src/") ||
    p.startsWith("/node_modules/") ||
    p.startsWith("/@vite/") ||
    p.startsWith("/@react-refresh") ||
    p.startsWith("/@fs/")
  );
}

async function fetchWithTimeout(request, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function isRateLimitOrBadHtml(response) {
  if (!response) return true;
  if (response.status === 429 || response.status >= 500 || response.status === 404) {
    return true;
  }
  const ct = (response.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("text/plain")) {
    try {
      const sample = (await response.clone().text()).slice(0, 160);
      if (/rate\s*exceeded/i.test(sample)) return true;
    } catch (_) {}
  }
  if (ct.includes("text/html")) {
    try {
      const sample = (await response.clone().text()).slice(0, 240);
      if (/^\s*rate\s*exceeded/i.test(sample)) return true;
    } catch (_) {}
  }
  return false;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // 1) Navigation requests: serve live page normally; on 429/5xx/timeout/offline
  //    transparently return the cached original backup game with 200 OK.
  if (req.mode === "navigate") {
    if (url.pathname.endsWith("/backup-app.html")) {
      event.respondWith(getBackupHtmlResponse().catch(() => fetch(req)));
      return;
    }
    event.respondWith(
      (async () => {
        try {
          const res = await fetchWithTimeout(req, 4500);
          if (await isRateLimitOrBadHtml(res)) {
            return await getBackupHtmlResponse();
          }
          return res;
        } catch (_) {
          try {
            return await getBackupHtmlResponse();
          } catch (__) {
            return new Response("", { status: 503 });
          }
        }
      })()
    );
    return;
  }

  // 2) Backup bundle & static game assets: cache-first to eliminate repeat
  //    requests and survive Rate exceeded bursts cleanly.
  if (isStaticCacheable(url)) {
    const cacheName = url.pathname.includes("/backup") || url.pathname.endsWith("/icon.jpg") || url.pathname.endsWith("/manifest.json")
      ? BACKUP_CACHE
      : ASSET_CACHE;
    event.respondWith(
      (async () => {
        const cache = await caches.open(cacheName);
        const cached = await cache.match(req.url);
        if (cached && cached.ok) return cached;
        try {
          const res = await fetch(req);
          if (res && res.ok) {
            cache.put(req.url, res.clone()).catch(() => {});
          } else if (res && (res.status === 429 || res.status >= 500) && cached) {
            return cached;
          }
          return res;
        } catch (_) {
          if (cached) return cached;
          return new Response("", { status: 503 });
        }
      })()
    );
    return;
  }

  // 3) Dev modules: always network-first (live edits show immediately), with
  //    one silent retry if the proxy briefly returns 429 or 5xx.
  if (isDevModuleRequest(url)) {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(req);
          if (res && (res.status === 429 || res.status >= 500)) {
            await new Promise((r) => setTimeout(r, 450));
            return await fetch(req);
          }
          return res;
        } catch (_) {
          await new Promise((r) => setTimeout(r, 450));
          return await fetch(req);
        }
      })()
    );
  }
});
