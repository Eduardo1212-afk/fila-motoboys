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

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").then(r => setInterval(() => r.update().catch(() => {}), 10 * 60000)).catch(() => {});
  // quando sai versão nova, a tela se recarrega sozinha (a fila fica guardada no aparelho)
  const tinha = !!navigator.serviceWorker.controller; let recarregou = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (tinha && !recarregou) { recarregou = true; location.reload(); } });
}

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
if (!S.tels) S.tels = {};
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
  const tel = typeof m.tel === "string" && /^\d{10,11}$/.test(m.tel) ? m.tel : "";
  if (tel && S.tels[id] !== tel) { S.tels[id] = tel; salvar(); }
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
    chamada: ch && !ch.saiu && !ch.fim && Date.now() - ch.em < JANELA_CHAMADA ? ch.em : 0,
    rota: ch && ch.rota ? ch.rota : ""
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

  const at = typeof atualValido === "function" ? atualValido() : null;
  if (at) {
    document.querySelector("#box-proximo .tag").textContent = "CHAMADO AGORA";
    $("prox-nome").textContent = at.nome;
    $("prox-info").textContent = `Chamado ${at.vezes || 1}x${at.chegou ? " · ✔ chegou" : ""}${prox ? " · depois dele: " + prox.nome : ""}`;
    $("chamar-proximo").textContent = "📣 CHAMAR DE NOVO";
    $("chamar-proximo").disabled = false;
    contatoLinks(at.id, at.nome, (S.chamadas[at.id] && S.chamadas[at.id].rota) || "");
  } else {
    document.querySelector("#box-proximo .tag").textContent = "PRÓXIMO DA VEZ";
    $("prox-nome").textContent = prox ? prox.nome : "Fila vazia";
    $("prox-info").textContent = prox ? `Na fila desde ${hora(prox.entrouEm)} (${minutos(prox.entrouEm)})` : "Ninguém esperando agora";
    $("chamar-proximo").textContent = "📣 CHAMAR PRÓXIMO";
    $("chamar-proximo").disabled = !prox;
    contatoLinks(prox ? prox.id : "", prox ? prox.nome : "", "");
  }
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
    const hrl = el("div", "hr", `Entrou ${hora(v.entrouEm)} · ${minutos(v.entrouEm)}${v.pausado ? " · PAUSADO" : ""} · `);
    const nb = el("a", "", S.tels[v.id] ? "📞 " + S.tels[v.id] : "sem número");
    nb.href = "#"; nb.style.color = S.tels[v.id] ? "var(--muted)" : "var(--yellow)";
    nb.onclick = ev => { ev.preventDefault(); editarNumero(v.id, v.nome); };
    hrl.append(nb); info.append(hrl);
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
    const hr = el("div", "hr", `Chamado ${hora(c.em)}${c.rota ? " · rota " + c.rota : ""} · `);
    hr.append(c.saiu ? el("span", "ok-visto", `🛵 saiu na rota ${c.saiu}`) : c.visto ? el("span", "ok-visto", "✔ viu e está indo") : el("span", "", "⏳ aguardando ele confirmar"));
    info.append(hr); li.append(info);
    const b = el("button", "ic call", "🔁"); b.title = "Chamar de novo";
    b.onclick = () => { c.em = Date.now(); c.visto = false; salvar(); render(); enviarEstado(id); mandarPush(id); toast("Chamando de novo…"); };
    const ac = el("div", "acoes"); ac.append(b);
    if (S.atual && S.atual.id === id && !c.saiu && !c.fim) {   // libera a vez na mão (ex.: saiu sem rota no Suitable)
      const bx = el("button", "ic", "✔"); bx.title = "Encerrar a vez dele";
      bx.onclick = () => confirmar(`Encerrar a vez de ${c.nome}? Ele não será mais chamado.`, () => { encerrarAtual(); salvar(); render(); transmitir(); ultimaFila = ""; publicarFila(); toast(`✔ Vez de ${c.nome} encerrada`, 4000); });
      ac.append(bx);
    }
    li.append(ac); uc.append(li);
  }

  const ss = $("suit-status");
  if (ss) {
    ss.classList.toggle("hidden", suitOk === null);
    ss.textContent = suitOk === true ? "🔗 Suitable ligado: quem sair em rota sai da fila sozinho" : "⚠️ Suitable desligado (" + suitOk + ")";
  }
  document.querySelectorAll("#modo button").forEach(b => b.classList.toggle("on", b.dataset.v === S.aoChamar));
  $("ligacao").textContent = LS.get("bc_macro") ? "📞 Ligação para o motoboy: ligada" : "📞 Configurar ligação para o motoboy";
  $("ligar-kds").textContent = kdsOk ? "🔗 KDS ligado: o botão da Expedição chama daqui" : "🔗 Ligar ao KDS";
  if (typeof publicarFila === "function") publicarFila();
  $("som").textContent = somLigado ? "🔔 Som: ligado" : "🔕 Som: desligado";
}
setInterval(render, 30000);

// ---------- Aviso com tela bloqueada (push) ----------
function mandarPush(id) {
  const ep = S.push[id] || "";
  if (!PUSH_URL) return;
  const rota = (S.chamadas[id] && S.chamadas[id].rota) || "";
  fetch(PUSH_URL + "/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, endpoint: ep || undefined, rota }) })
    .then(r => r.json()).then(d => {
      if (d && d.expirou) { delete S.push[id]; salvar(); render(); }
      const nm = (S.chamadas[id] && S.chamadas[id].nome) || "o motoboy";
      if (d && d.semInscricao) toast(`⚠️ ${nm} não ativou os avisos no celular: só toca com o app aberto`, 7000);
      else if (d && d.status && (d.status < 200 || d.status >= 300)) toast(`⚠️ Aviso para ${nm} falhou (código ${d.status})`, 6000);
    })
    .catch(() => toast("⚠️ Não consegui falar com o servidor de avisos", 4000));
}

// ---------- Suitable: quem sai em rota sai da fila ----------
const normal = t => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase();
let suitOk = null;
async function checarRotas() {
  if (!PUSH_URL) return;
  try {
    const r = await fetch(PUSH_URL + "/suitable/rotas");
    const d = await r.json();
    if (!r.ok || !Array.isArray(d.rotas)) { suitOk = d && d.erro ? d.erro : "erro " + r.status; render(); return; }
    suitOk = true;
    const sairam = [];
    for (const v of [...S.fila]) {
      // por id do Suitable; sem id, pelo nome (só se for único)
      let rotas = v.sid ? d.rotas.filter(x => x.motoboy === v.sid) : d.rotas.filter(x => normal(x.nome) === normal(v.nome));
      if (!v.sid && new Set(rotas.map(x => x.motoboy)).size !== 1) rotas = [];
      // só conta rota que saiu DEPOIS que ele entrou na fila (ignora rota antiga esquecida aberta)
      const rota = rotas.find(x => x.saiu && x.saiu > v.entrouEm - 60000);
      if (rota) sairam.push([v, rota]);
    }
    // quem foi chamado e já saiu com uma rota (mesmo que outra): encerra a chamada (para de tocar e libera a rota pedida)
    let encerrou = false;
    for (const [cid, c] of Object.entries(S.chamadas)) {
      if (c.saiu || Date.now() - c.em > 3 * 3600e3) continue;
      let rotas = c.sid ? d.rotas.filter(x => x.motoboy === c.sid) : d.rotas.filter(x => normal(x.nome) === normal(c.nome));
      if (!c.sid && new Set(rotas.map(x => x.motoboy)).size !== 1) rotas = [];
      const rota = rotas.find(x => x.saiu && x.saiu > c.em - 60000);
      if (!rota) continue;
      c.saiu = rota.rota; c.visto = true; encerrou = true;
      if (S.atual && S.atual.id === cid) S.atual = null;
      enviarEstado(cid);
    }
    if (encerrou) { salvar(); ultimaFila = ""; publicarFila(); }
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

// ---------- WhatsApp oficial: a mensagem sai sozinha do número da pizzaria ----------
function mandarWhats(id) {
  const senha = LS.get("bc_token"), t = S.tels[id], c = S.chamadas[id];
  if (!PUSH_URL || !senha) return;
  if (!t) { toast(`💬 ${(c && c.nome) || "Motoboy"} sem número: toque em "sem número" na lista para cadastrar`, 6000); return; }
  // no máximo 1 WhatsApp por minuto para o mesmo motoboy (chamar de novo logo em seguida só toca o app)
  mandarWhats.ult = mandarWhats.ult || {};
  if (Date.now() - (mandarWhats.ult[id] || 0) < 60000) return;
  mandarWhats.ult[id] = Date.now();
  fetch(PUSH_URL + "/whatsapp", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: senha, tel: t, nome: (c && c.nome) || "", rota: (c && c.rota) || "" }) })
    .then(r => r.json().catch(() => ({})).then(d => ({ r, d })))
    .then(({ r, d }) => {
      if (r.status === 503) return;   // WhatsApp ainda não configurado no servidor: segue só com o aviso do app
      if (d && d.ok) toast(`💬 WhatsApp enviado para ${(c && c.nome) || "o motoboy"}`, 3500);
      else toast(`⚠️ WhatsApp não foi: ${(d && d.erro) || "erro " + r.status}`, 8000);
    })
    .catch(() => toast("⚠️ Não consegui falar com o servidor do WhatsApp", 6000));
}
function editarNumero(id, nome) {
  const atual = S.tels[id] || "";
  const v = prompt(`Celular de ${nome} (com DDD):`, atual);
  if (v === null) return;
  let d = v.replace(/\D/g, ""); if (d.startsWith("55") && d.length >= 12) d = d.slice(2);
  if (d && (d.length < 10 || d.length > 11)) { toast("Número com DDD, ex.: 42 99999-8888", 4000); return; }
  if (d) S.tels[id] = d; else delete S.tels[id];
  salvar(); render(); ultimaFila = ""; publicarFila();
}

// ---------- WhatsApp / ligar com um toque ----------
const msgWhats = (nome, rota) => `🛵 ${nome}, é a sua vez! Venha buscar${rota ? " a rota " + rota : " o pedido"} na pizzaria.`;
function contatoLinks(id, nome, rota) {
  const t = id ? S.tels[id] : "";
  const w = $("wa-link"), l = $("tel-link");
  w.classList.toggle("hidden", !t); l.classList.toggle("hidden", !t);
  if (!t) return;
  w.href = "https://wa.me/55" + t + "?text=" + encodeURIComponent(msgWhats(nome, rota));
  w.textContent = "💬 WhatsApp " + nome;
  l.href = "tel:" + t; l.textContent = "📞 Ligar";
}

// ---------- Ligação pelo celular da pizzaria (MacroDroid) ----------
function ligarPara(id, numero) {
  const url = LS.get("bc_macro"); const t = numero || S.tels[id];
  if (!url || !t) { if (url && !t) toast(`📞 Sem número de ${(S.chamadas[id] && S.chamadas[id].nome) || "o motoboy"} para ligar`, 4000); return; }
  const sep = url.includes("?") ? "&" : "?";
  fetch(url + sep + "tel=" + encodeURIComponent(t) + "&t=" + Date.now(), { mode: "no-cors", cache: "no-store" })
    .catch(() => toast("📞 Não consegui falar com o celular da pizzaria", 5000));
}
$("ligacao").onclick = () => { $("macro-url").value = LS.get("bc_macro"); $("macro-msg").classList.add("hidden"); $("dlg-macro").showModal(); };
$("macro-fechar").onclick = () => $("dlg-macro").close();
$("macro-salvar").onclick = () => {
  const u = $("macro-url").value.trim();
  if (u && !/^https:\/\/trigger\.macrodroid\.com\/[\w-]+\/[\w-]+$/.test(u)) { const m = $("macro-msg"); m.textContent = "Cole o endereço do MacroDroid, tipo https://trigger.macrodroid.com/…/chamar"; m.classList.remove("hidden"); return; }
  LS.set("bc_macro", u); $("dlg-macro").close(); render(); toast(u ? "📞 Ligação ligada" : "📞 Ligação desligada", 3000);
};
$("macro-testar").onclick = () => {
  const u = $("macro-url").value.trim(); let n = $("macro-num").value.replace(/\D/g, "");
  if (!u || n.length < 10) { const m = $("macro-msg"); m.textContent = "Cole o endereço e coloque um número com DDD para testar."; m.classList.remove("hidden"); return; }
  LS.set("bc_macro", u); ligarPara("", n); toast("📞 Teste enviado: o celular da pizzaria deve ligar agora", 5000);
};

// ---------- A vez: quem está sendo chamado agora ----------
// Apertar "Chamar" de novo chama o MESMO motoboy (ninguém perde a vez). A vez só passa quando ele sai com
// uma rota no Suitable, ou quando o KDS responde "Próximo" (não apareceu).
function atualValido() {
  const a = S.atual; if (!a) return null;
  const c = S.chamadas[a.id];
  if (!c || c.saiu || c.fim || Date.now() - a.em > 2 * 3600e3) { S.atual = null; return null; }
  return a;
}
// encerra a vez de quem foi chamado (sem mandar nada para ele e sem colocar de volta na fila)
function encerrarAtual() {
  const a = atualValido(); if (!a) return null;
  const c = S.chamadas[a.id]; if (c) { c.fim = true; c.visto = true; }
  S.atual = null; enviarEstado(a.id);
  return a;
}
// "Próximo entregador" do KDS: quem estava na vez já foi atendido; chama o próximo da fila (uma vez só)
function passarVez(rota) {
  const a = encerrarAtual();
  const p = ordenada().find(x => !x.pausado && (!a || x.id !== a.id));
  if (!p) { salvar(); render(); transmitir(); ultimaFila = ""; publicarFila(); toast(`🍕 ${a ? a.nome + " liberado. " : ""}Fila vazia, nenhum motoboy para chamar`, 8000); if (somLigado) plim(); return; }
  if (a) toast(`✅ ${a.nome} liberado · chamando ${p.nome}`, 5000);
  chamar(p.id, rota);
}
function chamarVez(rota) {
  let a = atualValido();
  if (a && a.chegou) { encerrarAtual(); a = null; }   // ele já veio buscar: o próximo aperto chama o seguinte
  if (a) {
    const c = S.chamadas[a.id];
    c.em = Date.now(); c.visto = false; if (rota && !c.rota) c.rota = rota;
    a.vezes = (a.vezes || 1) + 1;
    salvar(); render(); enviarEstado(a.id); mandarPush(a.id); ligarPara(a.id); mandarWhats(a.id);
    toast(`📣 Chamando ${a.nome} de novo (${a.vezes}ª vez)`, 5000);
    return;
  }
  const p = ordenada().find(x => !x.pausado);
  if (!p) { toast(`🍕 ${rota ? "Rota " + rota + ": " : ""}fila vazia, nenhum motoboy para chamar`, 8000); if (somLigado) plim(); return; }
  chamar(p.id, rota);
}
function pularAtual() {
  const a = atualValido();
  if (!a) { chamarVez(""); return; }
  const c = S.chamadas[a.id]; c.fim = true; c.visto = true;
  const t = Date.now(), v = S.fila.find(x => x.id === a.id);
  if (v) { v.ordem = t; v.pausado = false; }
  else S.fila.push({ id: a.id, nome: a.nome, sid: c.sid || 0, entrouEm: t, ordem: t, pausado: false });
  S.atual = null; enviarEstado(a.id);
  enviarPara(a.id, { t: "aviso", txt: "Você não apareceu quando chamado e foi para o final da fila." });
  const p = ordenada().find(x => !x.pausado && x.id !== a.id);
  if (!p) { salvar(); render(); transmitir(); toast(`⏭ ${a.nome} foi para o final da fila. Não há outro motoboy para chamar.`, 8000); return; }
  toast(`⏭ ${a.nome} não apareceu e foi para o final da fila`, 5000);
  chamar(p.id, c.rota || "");
}
function marcarChegou() {
  const a = atualValido(); if (!a) return;
  a.chegou = true; salvar(); render(); toast(`✅ ${a.nome} chegou para buscar`, 4000);
}

// ---------- Ligação com o KDS (botão Chamar entregador da Expedição) ----------
const b64ToBytes = s => { s = s.replace(/-/g, "+").replace(/_/g, "/"); s += "=".repeat((4 - s.length % 4) % 4); return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const mesmos = (a, b) => a && b && a.byteLength === b.byteLength && new Uint8Array(a).every((x, i) => x === b[i]);
let kdsOk = false;
async function ligarKDS(senha, silencioso) {
  if (!PUSH_URL || !senha) return false;
  try {
    if (!("serviceWorker" in navigator) || !("PushManager" in window)) throw new Error("este aparelho não recebe avisos do KDS (use o Chrome)");
    if (Notification.permission === "default") await Notification.requestPermission();
    if (Notification.permission !== "granted") throw new Error("as notificações estão bloqueadas neste navegador — libere nas permissões do site");
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await fetch(PUSH_URL + "/key").then(r => r.json());
    const chave = b64ToBytes(publicKey);
    let sub = await reg.pushManager.getSubscription();
    if (sub && !mesmos(sub.options && sub.options.applicationServerKey, chave)) { await sub.unsubscribe(); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: chave });
    const k = sub.toJSON().keys || {};
    const r = await fetch(PUSH_URL + "/balcao/registrar", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: senha, endpoint: sub.endpoint, p256dh: k.p256dh, auth: k.auth }) });
    if (r.status === 401) throw new Error("senha errada");
    if (!r.ok) throw new Error("o servidor respondeu " + r.status);
    kdsOk = true; ultimaFila = ""; publicarFila(); render();
    return true;
  } catch (e) {
    kdsOk = false; render();
    if (!silencioso) { const m = $("kds-msg"); m.textContent = "Não consegui ligar: " + e.message; m.classList.remove("hidden"); }
    return false;
  }
}
$("ligar-kds").onclick = () => { $("kds-senha").value = LS.get("bc_token"); $("kds-msg").classList.add("hidden"); $("dlg-kds").showModal(); };
$("kds-cancel").onclick = () => $("dlg-kds").close();
$("kds-ok").onclick = async () => {
  const senha = $("kds-senha").value.trim(); if (!senha) return;
  LS.set("bc_token", senha);
  if (await ligarKDS(senha, false)) { $("dlg-kds").close(); toast("🔗 Balcão ligado ao KDS", 3000); }
};
if (LS.get("bc_token") && "Notification" in window && Notification.permission === "granted") ligarKDS(LS.get("bc_token"), true);

// pedido vindo do KDS (chega pelo aviso do servidor)
const vistosKDS = new Set();
if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", e => {
  const d = e.data || {};
  if (d.t !== "chamar" || vistosKDS.has(d.em)) return;
  vistosKDS.add(d.em);
  const rota = typeof d.rota === "string" ? d.rota.slice(0, 20) : "";
  filaEm = 0;   // comando do KDS: publica a fila de novo logo em seguida (1 s)
  if (rota === "!encerrar") {   // KDS: tira quem está na vez, sem chamar ninguém e sem mandar mensagem
    const a = encerrarAtual(); salvar(); render(); transmitir(); ultimaFila = ""; publicarFila();
    if (a) toast(`✔ Vez de ${a.nome} encerrada pelo KDS`, 5000); return;
  }
  if (rota.startsWith("!passar")) return passarVez(rota.slice(7).trim());
  if (rota.startsWith("!")) { if (rota === "!proximo") return pularAtual(); if (rota === "!chegou") return marcarChegou(); return; }
  if (rota === "!proximo") return pularAtual();
  if (rota === "!chegou") return marcarChegou();
  chamarVez(rota);
});

// publica quem é o próximo (para o KDS mostrar). Só quando muda, no máximo a cada 15 s.
let ultimaFila = "", filaT = null, filaEm = 0;
function publicarFila() {
  const senha = LS.get("bc_token"); if (!PUSH_URL || !senha || !kdsOk) return;
  const ativos = ordenada().filter(x => !x.pausado);
  const chamados = Object.values(S.chamadas).filter(c => c.rota && Date.now() - c.em < 3 * 3600e3)
    .sort((a, b) => b.em - a.em).slice(0, 15).map(c => ({ rota: c.saiu || c.rota, nome: c.nome, em: c.em, visto: !!c.visto }));
  const a = atualValido();
  if (a) chamados.unshift({ rota: "@atual:" + (S.tels[a.id] || ""), nome: a.nome, em: a.em, visto: !!a.chegou });
  if (ativos[0]) chamados.unshift({ rota: "@prox:" + (S.tels[ativos[0].id] || ""), nome: ativos[0].nome, em: 1, visto: false });
  // fila completa para o KDS (até 12): "@fila" ou "@fila:p" (pausado); em = hora que entrou
  const filaKds = ordenada().slice(0, 12).map(x => ({ rota: "@fila" + (x.pausado ? ":p" : ""), nome: x.nome, em: x.entrouEm || 1, visto: false }));
  chamados.splice((ativos[0] ? 1 : 0) + (a ? 1 : 0), 0, ...filaKds);
  chamados.unshift({ rota: "@versao", nome: "27", em: 1, visto: false });   // para conferir de fora qual versão o balcão está usando
  const dados = { proximo: ativos[0] ? ativos[0].nome : "", total: ativos.length, chamados };
  const j = JSON.stringify(dados); if (j === ultimaFila) return;
  clearTimeout(filaT);
  filaT = setTimeout(() => {
    filaEm = Date.now(); ultimaFila = j;
    fetch(PUSH_URL + "/balcao/fila", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: senha, ...dados }) }).catch(() => { ultimaFila = ""; });
  }, Math.max(1000, 3000 - (Date.now() - filaEm)));
}

// ---------- Ações ----------
function chamar(id, rota) {
  const v = S.fila.find(x => x.id === id); if (!v) return;
  S.chamadas[id] = { em: Date.now(), visto: false, nome: v.nome, rota: rota || "", sid: v.sid || 0 };
  S.atual = { id, nome: v.nome, em: Date.now(), vezes: 1, chegou: false };
  if (S.aoChamar === "remover") S.fila = S.fila.filter(x => x.id !== id);
  else { v.ordem = Date.now(); v.pausado = false; }
  salvar(); render(); transmitir(); mandarPush(id); ligarPara(id); mandarWhats(id);
  toast(conexoes.get(id) && [...conexoes.get(id)].some(c => c.open) ? `📣 Chamando ${v.nome}…` : `📣 ${v.nome} chamado (celular dele está desconectado agora — vai tocar quando voltar)`, 4000);
}
$("chamar-proximo").onclick = () => chamarVez("");
document.querySelectorAll("#modo button").forEach(b => b.onclick = () => { S.aoChamar = b.dataset.v; salvar(); render(); });
$("som").onclick = () => { somLigado = !somLigado; LS.set("bc_som", somLigado ? "1" : "0"); render(); };
$("limpar").onclick = () => confirmar("Limpar a fila inteira? Use no início ou fim do turno.", () => {
  S.fila = []; S.chamadas = {}; S.atual = null; salvar(); render(); transmitir(); toast("Fila limpa ✅");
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

// versão visível no canto, para conferir se o tablet atualizou
{ const v = document.createElement("div"); v.textContent = "versão 27"; v.style.cssText = "position:fixed;right:8px;bottom:6px;font-size:12px;opacity:.6;pointer-events:none;z-index:9"; document.body.append(v); }
