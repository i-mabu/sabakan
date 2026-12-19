// ------------------------------------------------------------
// sabakan Service Worker
// 方針: 鮮度表示を壊さないため、API / SSE / WebSocket / healthz は一切キャッシュしない。
// キャッシュするのはアプリシェル (index / manifest / icons) とハッシュ付き静的アセットのみ。
// オフライン時はシェルを表示し、UI 側の「切断・最終更新」表示で古さが分かる状態にする。
// ------------------------------------------------------------
const CACHE = "sabakan-shell-v2";
const SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icons/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  // ------------------
  // 変更系は素通し
  // ------------------
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // ------------------------------------------------------------
  // API / SSE / healthz はネットワークのみ (キャッシュで鮮度を偽らない)
  // ------------------------------------------------------------
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/") || url.pathname === "/healthz") {
    return;
  }
  // ----------------------------------------------
  // ハッシュ付きアセットは不変なのでキャッシュ優先
  // ----------------------------------------------
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })),
    );
    return;
  }
  // ------------------------------------------------------------
  // ナビゲーション等はネットワーク優先、オフライン時のみシェルへフォールバック
  // ------------------------------------------------------------
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && (url.pathname === "/" || url.pathname === "/index.html")) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put("/index.html", copy));
        }
        return res;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE);
        if (req.mode === "navigate") {
          const shell = await cache.match("/index.html");
          if (shell) return shell;
        }
        const hit = await cache.match(req);
        if (hit) return hit;
        return new Response("オフラインです", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }),
  );
});

// ------------------------------------------------------------
// Web Push: サーバーからの通知を表示する (購読は UI の opt-in 操作でのみ行う)
// ------------------------------------------------------------
self.addEventListener("push", (event) => {
  let data = { title: "sabakan", body: "", url: "/" };
  try {
    if (event.data) data = { ...data, ...event.data.json() };
  } catch {
    if (event.data) data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/icons/icon.svg",
      badge: "/icons/icon.svg",
      data: { url: data.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          client.navigate(url).catch(() => undefined);
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
