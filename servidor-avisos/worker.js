// Servidor de avisos (Web Push) da Fila dos Motoboys — Cloudflare Worker.
// Precisa de um KV namespace ligado com o nome FILA.
// As chaves de assinatura são criadas aqui dentro na primeira vez e ficam guardadas no KV.

const ORIGEM_PERMITIDA = "https://eduardo1212-afk.github.io";
const SERVICOS_PUSH = [
  "fcm.googleapis.com", "android.googleapis.com",
  "updates.push.services.mozilla.com", "push.services.mozilla.com",
  "web.push.apple.com", "notify.windows.com"
];

const cors = {
  "Access-Control-Allow-Origin": ORIGEM_PERMITIDA,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400"
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });

const b64url = buf => {
  let s = ""; new Uint8Array(buf).forEach(b => s += String.fromCharCode(b));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

let cache = null;
async function chaves(env) {
  if (cache) return cache;
  let salvo = await env.FILA.get("vapid", "json");
  if (!salvo) {
    const par = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    salvo = {
      privada: await crypto.subtle.exportKey("jwk", par.privateKey),
      publica: b64url(await crypto.subtle.exportKey("raw", par.publicKey))
    };
    await env.FILA.put("vapid", JSON.stringify(salvo));
  }
  const privada = await crypto.subtle.importKey("jwk", salvo.privada, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  cache = { privada, publica: salvo.publica };
  return cache;
}

async function jwtVapid(aud, privada) {
  const enc = new TextEncoder();
  const head = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64url(enc.encode(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "mailto:fila@example.com"
  })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privada, enc.encode(head + "." + body));
  return head + "." + body + "." + b64url(sig);
}

// ---------- Integração com o Suitable ----------
// Precisa dos segredos SUITABLE_CLIENT_ID e SUITABLE_CLIENT_SECRET (Settings → Variables and Secrets).
const SUITABLE = "https://api.suit.com.br";
let tokenSuitable = null, tokenExpira = 0;
async function suitableToken(env) {
  if (tokenSuitable && Date.now() < tokenExpira - 60000) return tokenSuitable;
  const r = await fetch(SUITABLE + "/api/auth/token/", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Authorization": "Basic " + btoa(env.SUITABLE_CLIENT_ID + ":" + env.SUITABLE_CLIENT_SECRET)
    },
    body: "grant_type=client_credentials"
  });
  if (!r.ok) throw new Error("token " + r.status);
  const d = await r.json();
  tokenSuitable = d.access_token;
  tokenExpira = Date.now() + (Number(d.expires_in) || 3600) * 1000;
  return tokenSuitable;
}
async function suitableGet(env, caminho) {
  let t = await suitableToken(env);
  let r = await fetch(SUITABLE + caminho, { headers: { Authorization: "Bearer " + t } });
  if (r.status === 401) { tokenSuitable = null; t = await suitableToken(env); r = await fetch(SUITABLE + caminho, { headers: { Authorization: "Bearer " + t } }); }
  if (!r.ok) throw new Error("api " + r.status);
  return r.json();
}
// Horários do Suitable vêm sem fuso (horário de Brasília)
const quando = s => s ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s + "-03:00") : 0;

let cacheMotoboys = null, cacheMotoboysEm = 0, cacheRotas = null, cacheRotasEm = 0;
async function motoboysSuitable(env) {
  if (cacheMotoboys && Date.now() - cacheMotoboysEm < 5 * 60000) return cacheMotoboys;
  const d = await suitableGet(env, "/api/motoboy/list?active=true&page_size=100");
  cacheMotoboys = (d.results || []).map(m => ({ id: m.id, nome: m.name }));
  cacheMotoboysEm = Date.now();
  return cacheMotoboys;
}
async function rotasAtivas(env) {
  if (cacheRotas && Date.now() - cacheRotasEm < 15000) return cacheRotas;
  const lista = [], pendentes = [];
  for (let p = 1; p <= 3; p++) {
    const d = await suitableGet(env, `/api/route/list?status=dispatched&status=pending&page_size=100&page=${p}`);
    for (const r of d.results || []) {
      if (r.status === "pending") {
        const peds = (r.orders || []).map(o => o.order || {});
        const bairros = [...new Set(peds.map(o => String((o.delivery_address || {}).neighborhood || "")
          .replace(/\s*\([^)]*\)\s*$/, "").trim()).filter(Boolean))];
        const horas = peds.map(o => o.delivery_time).filter(Boolean).sort();
        pendentes.push({ rota: r.name, pedidos: peds.length, prontos: peds.filter(o => o.status === "ready").length,
          bairros, entregaAte: horas[0] || "", criada: quando(r.created_at),
          motoboy: r.motoboy ? r.motoboy.name : "" });
      } else if (r.motoboy && r.motoboy.id) {
        lista.push({ motoboy: r.motoboy.id, nome: r.motoboy.name, rota: r.name, saiu: quando(r.dispatched_at) });
      }
    }
    if (!d.results || d.results.length < 100) break;
  }
  pendentes.sort((a, b) => a.criada - b.criada);
  cacheRotas = { rotas: lista, pendentes }; cacheRotasEm = Date.now();
  return cacheRotas;
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!env.FILA) return json({ erro: "KV FILA não está ligado ao Worker" }, 500);
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/key") {
      const k = await chaves(env);
      return json({ publicKey: k.publica });
    }

    if (req.method === "POST" && url.pathname === "/push") {
      let dados;
      try { dados = await req.json(); } catch (e) { return json({ erro: "json" }, 400); }
      let alvo;
      try { alvo = new URL(String(dados.endpoint || "")); } catch (e) { return json({ erro: "endpoint" }, 400); }
      const okHost = alvo.protocol === "https:" &&
        SERVICOS_PUSH.some(h => alvo.hostname === h || alvo.hostname.endsWith("." + h));
      if (!okHost) return json({ erro: "endpoint não permitido" }, 400);

      const k = await chaves(env);
      const jwt = await jwtVapid(alvo.origin, k.privada);
      const r = await fetch(alvo.toString(), {
        method: "POST",
        headers: {
          "Authorization": `vapid t=${jwt}, k=${k.publica}`,
          "TTL": "600",
          "Urgency": "high",
          "Content-Length": "0"
        }
      });
      // 404/410 = inscrição expirou (o motoboy precisa abrir o app de novo)
      return json({ status: r.status, expirou: r.status === 404 || r.status === 410 }, r.ok ? 200 : 502);
    }

    if (req.method === "GET" && url.pathname.startsWith("/suitable/")) {
      if (!env.SUITABLE_CLIENT_ID || !env.SUITABLE_CLIENT_SECRET) return json({ erro: "Suitable não configurado" }, 503);
      try {
        if (url.pathname === "/suitable/motoboys") return json({ motoboys: await motoboysSuitable(env) });
        if (url.pathname === "/suitable/rotas") return json({ ...(await rotasAtivas(env)), agora: Date.now() });
      } catch (e) { return json({ erro: "Suitable: " + e.message }, 502); }
      return json({ erro: "rota" }, 404);
    }

    if (url.pathname === "/") return new Response("Fila dos Motoboys — servidor de avisos OK", { headers: cors });
    return json({ erro: "rota" }, 404);
  }
};
