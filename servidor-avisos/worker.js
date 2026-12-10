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

// ---------- Push com mensagem (criptografado, RFC 8291) — usado para mandar comandos ao balcão ----------
const b64dec = s => { s = String(s).replace(/-/g, "+").replace(/_/g, "/"); s += "=".repeat((4 - s.length % 4) % 4); return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const junta = (...partes) => { const n = partes.reduce((t, p) => t + p.length, 0), out = new Uint8Array(n); let o = 0; for (const p of partes){ out.set(p, o); o += p.length; } return out; };
async function hkdf(salt, ikm, info, bytes) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, bytes * 8));
}
async function cifrar(texto, p256dh, auth) {
  const enc = new TextEncoder();
  const uaPub = b64dec(p256dh), authSec = b64dec(auth);
  const par = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", par.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, par.privateKey, 256));
  const ikm = await hkdf(authSec, shared, junta(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const chave = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const corpo = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, chave, junta(enc.encode(texto), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);   // 4096
  return junta(salt, rs, new Uint8Array([asPub.length]), asPub, corpo);
}
async function pushComMensagem(env, sub, obj) {
  const alvo = new URL(sub.endpoint);
  const k = await chaves(env);
  const jwt = await jwtVapid(alvo.origin, k.privada);
  const corpo = await cifrar(JSON.stringify(obj), sub.p256dh, sub.auth);
  return fetch(alvo.toString(), {
    method: "POST",
    headers: { "Authorization": `vapid t=${jwt}, k=${k.publica}`, "TTL": "60", "Urgency": "high",
      "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream" },
    body: corpo
  });
}
const pushPermitido = u => { try { const x = new URL(u); return x.protocol === "https:" && SERVICOS_PUSH.some(h => x.hostname === h || x.hostname.endsWith("." + h)); } catch (e) { return false; } };

// ---------- Conector do Claude (MCP) para o KDS chamar entregador ----------
// Endereço do conector: https://<worker>/mcp/<FILA_TOKEN>   (FILA_TOKEN = segredo criado na Cloudflare)
const FERRAMENTAS = [
  { name: "chamar_entregador", description: "Chama o próximo entregador da fila do balcão (o celular dele toca). Opcional: o nome da rota que ele vai levar.",
    inputSchema: { type: "object", properties: { rota: { type: "string", description: "Nome da rota, ex.: R6" } } } },
  { name: "ver_fila", description: "Mostra quem é o próximo da fila do balcão, quantos estão esperando e quem foi chamado para cada rota (pode ter até 1 minuto de atraso).",
    inputSchema: { type: "object", properties: {} } }
];
async function mcpChamar(env, args) {
  const reg = await env.FILA.get("balcao", "json");
  if (!reg || !reg.endpoint) return { texto: "O balcão ainda não foi ligado ao KDS. No tablet do balcão, toque em 'Ligar ao KDS'.", erro: true };
  const rota = String((args && args.rota) || "").slice(0, 20);
  const r = await pushComMensagem(env, reg, { t: "chamar", rota, em: Date.now() });
  if (r.status === 404 || r.status === 410) return { texto: "O aviso para o balcão expirou. No tablet do balcão, toque em 'Ligar ao KDS' de novo.", erro: true };
  if (!r.ok) return { texto: "Não consegui avisar o balcão (código " + r.status + ").", erro: true };
  return { texto: JSON.stringify({ ok: true, rota }) };
}
async function mcp(req, env) {
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
  let msg; try { msg = await req.json(); } catch (e) { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse" } }, { status: 400 }); }
  const um = async m => {
    if (!m || m.id === undefined || m.id === null) return null;   // notificação: sem resposta
    const ok = result => ({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return ok({ protocolVersion: (m.params && m.params.protocolVersion) || "2025-06-18",
      capabilities: { tools: {} }, serverInfo: { name: "Fila Motoboys", version: "1.0.0" } });
    if (m.method === "ping") return ok({});
    if (m.method === "tools/list") return ok({ tools: FERRAMENTAS });
    if (m.method === "tools/call") {
      const nome = m.params && m.params.name, args = (m.params && m.params.arguments) || {};
      let r;
      if (nome === "chamar_entregador") r = await mcpChamar(env, args);
      else if (nome === "ver_fila") { const f = await env.FILA.get("fila", "json"); r = { texto: JSON.stringify(f || { proximo: "", total: 0, em: 0 }) }; }
      else return { jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "ferramenta desconhecida" } };
      return ok({ content: [{ type: "text", text: r.texto }], isError: !!r.erro });
    }
    return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "método desconhecido" } };
  };
  const out = Array.isArray(msg) ? (await Promise.all(msg.map(um))).filter(Boolean) : await um(msg);
  if (!out || (Array.isArray(out) && !out.length)) return new Response(null, { status: 202 });
  return Response.json(out);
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
  const lista = [];
  for (let p = 1; p <= 3; p++) {
    const d = await suitableGet(env, `/api/route/list?status=dispatched&page_size=100&page=${p}`);
    for (const r of d.results || []) {
      if (r.motoboy && r.motoboy.id) lista.push({ motoboy: r.motoboy.id, nome: r.motoboy.name, rota: r.name, saiu: quando(r.dispatched_at) });
    }
    if (!d.results || d.results.length < 100) break;
  }
  cacheRotas = lista; cacheRotasEm = Date.now();
  return lista;
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (!env.FILA) return json({ erro: "KV FILA não está ligado ao Worker" }, 500);
    const url = new URL(req.url);

    // Conector do Claude para o KDS
    if (url.pathname.startsWith("/mcp/")) {
      if (!env.FILA_TOKEN || url.pathname !== "/mcp/" + env.FILA_TOKEN) return new Response("não autorizado", { status: 401 });
      return mcp(req, env);
    }
    // O balcão se registra para receber os pedidos do KDS, e publica quem é o próximo da fila
    if (req.method === "POST" && (url.pathname === "/balcao/registrar" || url.pathname === "/balcao/fila")) {
      let d; try { d = await req.json(); } catch (e) { return json({ erro: "json" }, 400); }
      if (!env.FILA_TOKEN || d.token !== env.FILA_TOKEN) return json({ erro: "senha errada" }, 401);
      if (url.pathname === "/balcao/registrar") {
        if (!pushPermitido(d.endpoint) || typeof d.p256dh !== "string" || typeof d.auth !== "string") return json({ erro: "inscrição inválida" }, 400);
        await env.FILA.put("balcao", JSON.stringify({ endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth, em: Date.now() }));
        return json({ ok: true });
      }
      const chamados = (Array.isArray(d.chamados) ? d.chamados : []).slice(0, 20).map(c => ({
        rota: String((c && c.rota) || "").slice(0, 20), nome: String((c && c.nome) || "").slice(0, 30),
        em: Number(c && c.em) || 0, visto: !!(c && c.visto) })).filter(c => c.rota && c.nome);
      await env.FILA.put("fila", JSON.stringify({ proximo: String(d.proximo || "").slice(0, 30), total: Number(d.total) || 0, chamados, em: Date.now() }));
      return json({ ok: true });
    }

    if (req.method === "GET" && url.pathname === "/key") {
      const k = await chaves(env);
      return json({ publicKey: k.publica });
    }

    // WhatsApp oficial (Cloud API da Meta): o balcão pede, o servidor manda a mensagem do número da pizzaria.
    // Segredos na Cloudflare: WA_TOKEN, WA_PHONE_ID e (recomendado) WA_TEMPLATE, um modelo aprovado com {{1}} = nome e {{2}} = rota.
    if (req.method === "POST" && url.pathname === "/whatsapp") {
      let d; try { d = await req.json(); } catch (e) { return json({ erro: "json" }, 400); }
      if (!env.FILA_TOKEN || d.token !== env.FILA_TOKEN) return json({ erro: "senha errada" }, 401);
      if (!env.WA_TOKEN || !env.WA_PHONE_ID) return json({ erro: "WhatsApp não configurado no servidor" }, 503);
      let tel = String(d.tel || "").replace(/\D/g, "");
      if (tel.startsWith("55") && tel.length >= 12) tel = tel.slice(2);
      if (tel.length < 10 || tel.length > 11) return json({ erro: "número inválido" }, 400);
      const nome = String(d.nome || "").slice(0, 40) || "Motoboy";
      const rota = String(d.rota || "").slice(0, 20);
      const params = Number(env.WA_PARAMS ?? 2);
      const corpo = env.WA_TEMPLATE
        ? { messaging_product: "whatsapp", to: "55" + tel, type: "template",
            template: { name: env.WA_TEMPLATE, language: { code: env.WA_LANG || "pt_BR" },
              components: params > 0 ? [{ type: "body", parameters: [nome, rota ? "a rota " + rota : "seu pedido"].slice(0, params).map(t => ({ type: "text", text: t })) }] : [] } }
        : { messaging_product: "whatsapp", to: "55" + tel, type: "text",
            text: { body: `🛵 ${nome}, é a sua vez! Venha buscar ${rota ? "a rota " + rota : "seu pedido"} na pizzaria.` } };
      const r = await fetch(`https://graph.facebook.com/${env.WA_VERSION || "v26.0"}/${env.WA_PHONE_ID}/messages`, {
        method: "POST", headers: { "Authorization": "Bearer " + env.WA_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify(corpo) });
      let resp = null; try { resp = await r.json(); } catch (e) {}
      if (!r.ok) return json({ ok: false, status: r.status, erro: (resp && resp.error && (resp.error.error_user_msg || resp.error.message)) || ("código " + r.status) }, 502);
      return json({ ok: true, id: resp && resp.messages && resp.messages[0] && resp.messages[0].id });
    }

    // O celular do motoboy se cadastra direto aqui (não depende da conexão com o balcão)
    if (req.method === "POST" && url.pathname === "/motoboy/registrar") {
      let d; try { d = await req.json(); } catch (e) { return json({ erro: "json" }, 400); }
      const id = String(d.id || "");
      if (!/^[A-Za-z0-9-]{8,80}$/.test(id) || !pushPermitido(d.endpoint) || typeof d.p256dh !== "string" || typeof d.auth !== "string") return json({ erro: "inscrição inválida" }, 400);
      const novo = JSON.stringify({ endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth });
      if ((await env.FILA.get("mb:" + id)) !== novo) await env.FILA.put("mb:" + id, novo, { expirationTtl: 60 * 24 * 3600 });
      return json({ ok: true });
    }

    if (req.method === "POST" && url.pathname === "/push") {
      let dados;
      try { dados = await req.json(); } catch (e) { return json({ erro: "json" }, 400); }
      // pelo id do motoboy: aviso com mensagem (mostra a rota)
      if (dados.id) {
        const sub = await env.FILA.get("mb:" + String(dados.id), "json");
        if (sub && sub.endpoint) {
          const r = await pushComMensagem(env, sub, { t: "vez", rota: String(dados.rota || "").slice(0, 20), em: Date.now() });
          if (r.status === 404 || r.status === 410) await env.FILA.delete("mb:" + String(dados.id));
          if (r.ok || !dados.endpoint) return json({ status: r.status, expirou: r.status === 404 || r.status === 410, via: "id" }, r.ok ? 200 : 502);
        } else if (!dados.endpoint) return json({ status: 0, semInscricao: true }, 404);
      }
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
        if (url.pathname === "/suitable/rotas") return json({ rotas: await rotasAtivas(env), agora: Date.now() });
      } catch (e) { return json({ erro: "Suitable: " + e.message }, 502); }
      return json({ erro: "rota" }, 404);
    }

    if (url.pathname === "/") return new Response("Fila dos Motoboys — servidor de avisos OK", { headers: cors });
    return json({ erro: "rota" }, 404);
  }
};
