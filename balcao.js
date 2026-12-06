import { PUSH_URL } from "./config.js?v=7";
import { desbloquearAudio, plim, manterTelaAcesa } from "./alarme.js";

const $ = id => document.getElementById(id);
const LS = {
  get(k, d = "") { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
};
const toast = (txt, ms = 2500) => { const t = $("toast"); t.textContent = txt; t.classList.remove("hidden"); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add("hidden"), ms); };
const hora = ms => ms ? new Date(ms).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }) : "--:--";
const minutos = ms => { const m = Math.max(0, Math.floor((Date.now() - ms) / 60000)); return m < 1 ? "agora" : m < 60 ? `há ${m} min` : `há ${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}`; };
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
const status = t => { $("status-con").textContent = t; };
const JANELA_CHAMADA = 30 * 60 * 1000;

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});

function novoCodigo() {
  const a = "abcdefghjkmnpqrstuvwxyz23456789"; let s = "";
  crypto.getRandomValues(new Uint32Array(12)).forEach(x => s += a[x % a.length]); return s;
}
let CODE = LS.get("bc_cod");
if (!CODE) { CODE = novoCodigo(); LS.set("bc_cod", CODE); }

// Estado da fila (fica salvo neste aparelho)
let S;
try { S = JSON.parse(LS.get("bc_estado", "null")); } catch (e) { S = null; }
if (!S || !Array.isArray(S.fila)) S = { fila: [], chamadas: {}, aoChamar: "remover" };
if (!S.push) S.push = {};
let somLigado = LS.get("bc_som", "1") !== "0";
const salvar = () => LS.set("bc_estado", JSON.stringify(S));

// ---------- Rede (os celulares dos motoboys se conectam direto aqui) ----------
const conexoes = new Map(); // id do motoboy -> Set de conexões
let peer = null;

function iniciarPeer() {
  if (typeof Peer === "undefined") { status("🔴 Sem internet"); setTimeout(iniciarPeer, 4000); return; }
  status("Conectando…");
  peer = new Peer("filamoto-" + CODE);
  peer.on("open", () => status("🟢 Ao vivo — recebendo motoboys"));
  peer.on("connection", c => {
    c.on("data", d => receber(c, d));
    c.on("close", () => { for (const set of conexoes.values()) set.delete(c); });
  });
  peer.on("disconnected", () => { status("🔴 Reconectando…"); setTimeout(() => { if (peer && !peer.destroyed) peer.reconnect(); }, 1500); });
  peer.on("error", e => {
    if (e.type === "unavailable-id") { status("⚠️ O balcão já está aberto em outra aba ou aparelho"); setTimeout(() => { try { peer.destroy(); } catch (x) {} iniciarPeer(); }, 8000); }
    else if (["network", "server-error", "socket-error", "socket-closed"].includes(e.type)) {
      status("🔴 Sem conexão — tentando…");
      try { peer.destroy(); } catch (x) {}
      setTimeout(iniciarPeer, 4000);
    }
  });
}

function limparNome(n) { return typeof n === "string" ? n.trim().replace(/\s+/g, " ").slice(0, 30) : ""; }

function receber(c, m) {
  if (!m || typeof m !== "object" || typeof m.id !== "string" || m.id.length > 80) return;
  const id = m.id;
  if (!conexoes.has(id)) conexoes.set(id, new Set());
  conexoes.get(id).add(c);
  const item = S.fila.find(x => x.id === id);
  const nome = limparNome(m.nome);
  const sid = Number.isInteger(m.sid) && m.sid > 0 ? m.sid : 0;
  if (item && sid && item.sid !== sid) { item.sid = sid; salvar(); }

  if (m.t === "oi") {
    if (item && nome && item.nome !== nome) { item.nome = nome; salvar(); render(); }
    enviarEstado(id);
  } else if (m.t === "join") {
    if (!nome) return;
    if (item) { enviarPara(id, { t: "aviso", txt: "Você já está na fila 👍" }); enviarEstado(id); return; }
    const agora = Date.now();
    S.fila.push({ id, nome, sid, entrouEm: agora, ordem: agora, pausado: false });
    salvar(); render(); transmitir(id);
    if (somLigado) plim();
  } else if (m.t === "sair") {
    if (item) { S.fila = S.fila.filter(x => x.id !== id); salvar(); render(); transmitir(); }
  } else if (m.t === "push") {
    const ep = typeof m.endpoint === "string" && m.endpoint.length < 1000 && m.endpoint.startsWith("https://") ? m.endpoint : "";
    if (ep && S.push[id] !== ep) { S.push[id] = ep; salvar(); render(); }
  } else if (m.t === "ok") {
    const ch = S.chamadas[id];
    if (ch && ch.em === m.em) { ch.visto = true; salvar(); render(); }
  }
}

function enviarPara(id, msg) {
  const set = conexoes.get(id); if (!set) return;
  for (const c of set) { if (c.open) { try { c.send(msg); } catch (e) {} } }
}
function estadoDe(id) {
  const ativos = ordenada().filter(x => !x.pausado);
  const item = S.fila.find(x => x.id === id);
  const ch = S.chamadas[id];
  return {
    t: "st",
    emFila: !!item,
    pos: item && !item.pausado ? ativos.findIndex(x => x.id === id) + 1 : 0,
    total: ativos.length,
    pausado: !!(item && item.pausado),
    entrouEm: item ? item.entrouEm : 0,
    chamada: ch && Date.now() - ch.em < JANELA_CHAMADA ? ch.em : 0
  };
}
function enviarEstado(id, extra) { enviarPara(id, { ...estadoDe(id), ...(extra || {}) }); }
function transmitir(novoId) { for (const id of conexoes.keys()) enviarEstado(id, id === novoId ? { entrou: true } : null); }

// ---------- Tela ----------
const ordenada = () => [...S.fila].sort((a, b) => a.ordem - b.ordem);

function render() {
  const lista = ordenada();
  const ativos = lista.filter(x => !x.pausado);
  const prox = ativos[0];

  $("prox-nome").textContent = prox ? prox.nome : "Fila vazia";
  $("prox-info").textContent = prox ? `Na fila desde ${hora(prox.entrouEm)} (${minutos(prox.entrouEm)})` : "Ninguém esperando agora";
  $("chamar-proximo").disabled = !prox;
  $("qtd").textContent = `(${ativos.length}${lista.length > ativos.length ? ` + ${lista.length - ativos.length} pausado` : ""})`;

  const ul = $("lista"); ul.innerHTML = "";
  if (!lista.length) ul.append(el("li", "vazio", "Nenhum motoboy na fila"));
  let n = 0;
  for (const v of lista) {
    if (!v.pausado) n++;
    const li = el("li", "item" + (prox && v.id === prox.id ? " first" : "") + (v.pausado ? " pausado" : ""));
    li.append(el("div", "n", v.pausado ? "⏸" : String(n)));
    const info = el("div", "info");
    info.append(el("div", "nm", v.nome));
    info.append(el("div", "hr", `Entrou ${hora(v.entrouEm)} · ${minutos(v.entrouEm)}${v.pausado ? " · PAUSADO" : ""}${PUSH_URL ? (S.push[v.id] ? " · 🔔 aviso ligado" : " · 🔕 sem aviso c/ tela bloqueada") : ""}`));
    li.append(info);
    const ac = el("div", "acoes");
    const b1 = el("button", "ic call", "📣"); b1.title = "Chamar"; b1.onclick = () => chamar(v.id);
    const b2 = el("button", "ic", v.pausado ? "▶️" : "⏸"); b2.title = v.pausado ? "Voltar pra fila" : "Pausar";
    b2.onclick = () => { v.pausado = !v.pausado; salvar(); render(); transmitir(); };
    const b3 = el("button", "ic", "✕"); b3.title = "Remover";
    b3.onclick = () => confirmar(`Remover ${v.nome} da fila?`, () => { S.fila = S.fila.filter(x => x.id !== v.id); salvar(); render(); transmitir(); });
    ac.append(b1, b2, b3); li.append(ac); ul.append(li);
  }

  const uc = $("chamados"); uc.innerHTML = "";
  const rec = Object.entries(S.chamadas).filter(([, c]) => Date.now() - c.em < 4 * 3600 * 1000)
    .sort((a, b) => b[1].em - a[1].em).slice(0, 8);
  if (!rec.length) uc.append(el("li", "vazio", "Ninguém chamado ainda"));
  for (const [id, c] of rec) {
    const li = el("li", "item");
    const info = el("div", "info");
    info.append(el("div", "nm", c.nome || "Motoboy"));
    const hr = el("div", "hr", `Chamado ${hora(c.em)} · `);
    hr.append(c.visto ? el("span", "ok-visto", "✔ viu e está indo") : el("span", "", "⏳ aguardando ele confirmar"));
    info.append(hr); li.append(info);
    const b = el("button", "ic call", "🔁"); b.title = "Chamar de novo";
    b.onclick = () => { c.em = Date.now(); c.visto = false; salvar(); render(); enviarEstado(id); mandarPush(id); insistir(id, c.em); toast("Chamando de novo…"); };
    const ac = el("div", "acoes"); ac.append(b); li.append(ac); uc.append(li);
  }

  // Barra fixa: botão com o nome do próximo + rotas esperando na expedição
  const bf = $("chamar-fixo");
  bf.disabled = !prox; bf.textContent = "📣 CHAMAR PRÓXIMO";
  const quem = document.createElement("span"); quem.className = "quem";
  quem.textContent = prox ? prox.nome : "fila vazia"; bf.append(quem);
  $("expedicao").classList.toggle("hidden", !pendentes);
  if (pendentes) {
    $("exp-qtd").textContent = `(${pendentes.length})`;
    const box = $("exp-lista"); box.innerHTML = "";
    if (!pendentes.length) box.append(el("div", "muted", "Nenhuma rota esperando entregador"));
    for (const r of pendentes) {
      const pronta = r.pedidos > 0 && r.prontos === r.pedidos;
      const d = el("div", "rota" + (pronta ? " pronta" : ""));
      d.append(el("div", "r-nome", r.rota));
      d.append(el("div", "r-info", `${r.pedidos} pedido${r.pedidos === 1 ? "" : "s"}${r.entregaAte ? " · até " + r.entregaAte : ""}`));
      if (r.bairros && r.bairros.length) d.append(el("div", "r-info", r.bairros.join(", ")));
      d.append(el("div", "r-est", pronta ? "✅ pronta pra sair" : `⏳ ${r.prontos}/${r.pedidos} prontos`));
      if (r.motoboy) d.append(el("div", "r-info", "🛵 " + r.motoboy));
      box.append(d);
    }
  }
  const ss = $("suit-status");
  if (ss) {
    ss.classList.toggle("hidden", suitOk === null);
    ss.textContent = suitOk === true ? "🔗 Suitable ligado: quem sair em rota sai da fila sozinho" : "⚠️ Suitable desligado (" + suitOk + ")";
  }
  document.querySelectorAll("#modo button").forEach(b => b.classList.toggle("on", b.dataset.v === S.aoChamar));
  $("som").textContent = somLigado ? "🔔 Som: ligado" : "🔕 Som: desligado";
}
setInterval(render, 30000);

// ---------- Aviso com tela bloqueada (push) ----------
function mandarPush(id) {
  const ep = S.push[id];
  if (!PUSH_URL || !ep) return;
  fetch(PUSH_URL + "/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: ep }) })
    .then(r => r.json()).then(d => {
      if (d && d.expirou) { delete S.push[id]; salvar(); render(); }
      if (d && d.status && (d.status < 200 || d.status >= 300)) toast(`⚠️ Aviso de tela bloqueada falhou (código ${d.status})`, 5000);
    })
    .catch(() => toast("⚠️ Não consegui falar com o servidor de avisos", 4000));
}

// ---------- Suitable: quem sai em rota sai da fila ----------
const normal = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase();
let suitOk = null, pendentes = null;
document.body.classList.add("com-barra");
async function checarRotas() {
  if (!PUSH_URL) return;
  try {
    const r = await fetch(PUSH_URL + "/suitable/rotas");
    const d = await r.json();
    if (!r.ok || !Array.isArray(d.rotas)) { suitOk = d && d.erro ? d.erro : "erro " + r.status; render(); return; }
    suitOk = true;
    pendentes = Array.isArray(d.pendentes) ? d.pendentes : null;
    const sairam = [];
    for (const v of [...S.fila]) {
      // por id do Suitable; sem id, pelo nome (só se for único)
      let rotas = v.sid ? d.rotas.filter(x => x.motoboy === v.sid) : d.rotas.filter(x => normal(x.nome) === normal(v.nome));
      if (!v.sid && new Set(rotas.map(x => x.motoboy)).size !== 1) rotas = [];
      // só conta rota que saiu DEPOIS que ele entrou na fila (ignora rota antiga esquecida aberta)
      const rota = rotas.find(x => x.saiu && x.saiu > v.entrouEm - 60000);
      if (rota) sairam.push([v, rota]);
    }
    if (sairam.length) {
      for (const [v, rota] of sairam) {
        S.fila = S.fila.filter(x => x.id !== v.id);
        enviarPara(v.id, { t: "aviso", txt: `🛵 Você saiu da fila: rota ${rota.rota} no Suitable. Boa entrega!` });
        toast(`🛵 ${v.nome} saiu da fila (rota ${rota.rota} no Suitable)`, 5000);
      }
      salvar(); render(); transmitir();
    } else render();
  } catch (e) { suitOk = "sem conexão"; render(); }
}
setInterval(checarRotas, 20000);
setTimeout(checarRotas, 2000);

// Repete o aviso a cada 30 s (até 3 vezes) enquanto o motoboy não confirmar
function insistir(id, em, vez = 1) {
  if (vez > 3) return;
  setTimeout(() => {
    const c = S.chamadas[id];
    if (!c || c.em !== em || c.visto) return;
    mandarPush(id); insistir(id, em, vez + 1);
  }, 30000);
}

// ---------- Ações ----------
function chamar(id) {
  const v = S.fila.find(x => x.id === id); if (!v) return;
  S.chamadas[id] = { em: Date.now(), visto: false, nome: v.nome };
  if (S.aoChamar === "remover") S.fila = S.fila.filter(x => x.id !== id);
  else { v.ordem = Date.now(); v.pausado = false; }
  salvar(); render(); transmitir(); mandarPush(id); insistir(id, S.chamadas[id].em);
  toast(conexoes.get(id) && [...conexoes.get(id)].some(c => c.open) ? `📣 Chamando ${v.nome}…` : `📣 ${v.nome} chamado (celular dele está desconectado agora — vai tocar quando voltar)`, 4000);
}
$("chamar-proximo").onclick = () => { const p = ordenada().find(x => !x.pausado); if (p) chamar(p.id); };
$("chamar-fixo").onclick = () => $("chamar-proximo").onclick();
document.querySelectorAll("#modo button").forEach(b => b.onclick = () => { S.aoChamar = b.dataset.v; salvar(); render(); });
$("som").onclick = () => { somLigado = !somLigado; LS.set("bc_som", somLigado ? "1" : "0"); render(); };
$("limpar").onclick = () => confirmar("Limpar a fila inteira? Use no início ou fim do turno.", () => {
  S.fila = []; S.chamadas = {}; salvar(); render(); transmitir(); toast("Fila limpa ✅");
});
$("tela-cheia").onclick = () => { document.documentElement.requestFullscreen?.().catch(() => {}); };

// Confirmação própria (botões grandes)
let acaoConf = null;
function confirmar(txt, fn) { $("conf-txt").textContent = txt; acaoConf = fn; $("dlg-conf").showModal(); }
$("conf-sim").onclick = () => { $("dlg-conf").close(); const f = acaoConf; acaoConf = null; f && f(); };
$("conf-nao").onclick = () => { $("dlg-conf").close(); acaoConf = null; };

// ---------- QR Code ----------
const linkEntrada = () => new URL("./", location.href).href + "#" + CODE;
function svgQR(txt) { const q = qrcode(0, "M"); q.addData(txt); q.make(); return q.createSvgTag({ cellSize: 8, margin: 2, scalable: true }); }
function desenharQR() {
  const link = linkEntrada();
  $("qrbox").innerHTML = svgQR(link); $("print-qr").innerHTML = svgQR(link); $("qr-link").textContent = link;
}
$("ver-qr").onclick = () => {
  if (typeof qrcode === "undefined") return toast("Sem internet para gerar o QR agora");
  desenharQR(); $("dlg-qr").showModal();
};
$("fechar-qr").onclick = () => $("dlg-qr").close();
$("imprimir").onclick = () => { $("dlg-qr").close(); setTimeout(() => window.print(), 150); };
$("novo-qr").onclick = () => { $("dlg-qr").close(); confirmar("Gerar QR novo? O QR impresso antigo para de funcionar e os motoboys precisam escanear o novo.", () => {
  CODE = novoCodigo(); LS.set("bc_cod", CODE);
  conexoes.clear(); try { peer.destroy(); } catch (e) {} iniciarPeer();
  desenharQR(); $("dlg-qr").showModal(); toast("QR novo gerado — imprima de novo");
}); };

document.addEventListener("pointerdown", () => { desbloquearAudio(); manterTelaAcesa(); }, { once: true });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && peer && peer.disconnected && !peer.destroyed) peer.reconnect();
});

render();
iniciarPeer();
