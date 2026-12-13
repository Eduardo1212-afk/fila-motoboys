// Deixa o site instalável como app. Sempre busca a versão nova primeiro.
const CACHE = "fila-v10";
self.addEventListener("install", e => self.skipWaiting());
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())
    // versão nova instalada: recarrega a tela do BALCÃO aberta (a dos motoboys não é mexida)
    .then(() => self.clients.matchAll({ type: "window", includeUncontrolled: true }))
    .then(cs => Promise.all(cs.filter(c => /balcao\.html/.test(c.url) && "navigate" in c).map(c => c.navigate(c.url).catch(() => {}))))
    .catch(() => {}));
});
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;
  e.respondWith(fetch(e.request, { cache: "no-cache" }).then(r => {
    const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)).catch(() => {}); return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});

// Toque na notificação: abre o app
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => {
    for (const c of cs) if ("focus" in c) return c.focus();
    return self.clients.openWindow("./");
  }));
});

// Avisos que chegam pelo servidor (funcionam com a tela bloqueada)
self.addEventListener("push", e => {
  try { self.registration.update(); } catch (x) {}
  let d = null;
  try { d = e.data ? e.data.json() : null; } catch (x) { d = null; }
  if (d && d.t === "chamar") {
    // pedido do KDS para o balcão: entrega à tela do balcão aberta
    e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => {
      cs.forEach(c => c.postMessage(d));
      const aberto = cs.some(c => c.url.includes("balcao") && c.visibilityState === "visible");
      if (!aberto) return self.registration.showNotification("📣 KDS pediu entregador" + (d.rota ? " · rota " + d.rota : ""), {
        body: "Abra a tela do balcão: ela precisa ficar aberta para chamar.", tag: "kds-" + d.em, icon: "icons/admin-192.png" });
    }));
    return;
  }
  const rota = d && d.t === "vez" && d.rota ? " · Rota " + d.rota : "";
  e.waitUntil(self.registration.showNotification("🛵 É A SUA VEZ!" + rota, {
    body: "Vá até o balcão agora" + rota + ". Toque para abrir.",
    tag: "chamada-" + Date.now(), requireInteraction: true, silent: false,
    vibrate: [900, 250, 900, 250, 900, 250, 900, 250, 900],
    icon: "icons/moto-192.png", badge: "icons/moto-192.png"
  }));
});
