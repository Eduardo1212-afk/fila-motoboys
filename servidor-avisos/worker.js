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

    if (url.pathname === "/") return new Response("Fila dos Motoboys — servidor de avisos OK", { headers: cors });
    return json({ erro: "rota" }, 404);
  }
};
