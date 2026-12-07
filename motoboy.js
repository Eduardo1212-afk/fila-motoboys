import { PUSH_URL } from "./config.js?v=7";
import { desbloquearAudio, audioPronto, tocarAlarme, pararAlarme, manterTelaAcesa } from "./alarme.js";

const $ = id => document.getElementById(id);
const LS = {
  get(k, d = "") { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
};
const telas = ["tela-nome", "tela-tel", "tela-fora", "tela-fila"];
const mostrar = id => telas.forEach(t => $(t).classList.toggle("hidden", t !== id));
const toast = (txt, ms = 3000) => { const t = $("toast"); t.textContent = txt; t.classList.remove("hidden"); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add("hidden"), ms); };
const hora = ms => new Date(ms).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
const status = t => { $("status-con").textContent = t; log("status: " + t); };
const DEBUG = location.search.includes("debug");
function log(t) { if (!DEBUG) return; let d = $("dbg"); if (!d) { d = document.createElement("pre"); d.id = "dbg"; d.style.cssText = "white-space:pre-wrap;font-size:12px;padding:12px;color:#9f9"; document.body.append(d); } d.textContent += new Date().toLocaleTimeString() + " " + t + "\n"; }
let tentativas = 0;

if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});

// Identidade do aparelho (impede entrar duas vezes)
let meuId = LS.get("mb_id");
if (!meuId) { meuId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now()); LS.set("mb_id", meuId); }
let nome = LS.get("mb_nome");
let sid = Number(LS.get("mb_sid", "0")) || 0; // id do entregador no Suitable
let tel = LS.get("mb_tel"); // celular, para a pizzaria ligar
let codigo = LS.get("mb_cod");
let querEntrar = false;

// Veio pelo QR Code? (link termina com #codigo)
const h = location.hash.slice(1);
if (/^[a-z0-9]{6,24}$/.test(h)) {
  codigo = h; LS.set("mb_cod", h); querEntrar = true;
  history.replaceState(null, "", location.pathname);
}

let st = null, alarmeAtivo = false, alarmeEm = 0;

// iPhone: notificações só funcionam com o app instalado na Tela de Início
const ehIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const instalado = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches || matchMedia("(display-mode: fullscreen)").matches;
if (ehIOS && !instalado) $("ios-aviso").classList.remove("hidden");

// ---------- Conexão com o balcão ----------
let peer = null, conn = null, retry = null, abertoTimer = null;

function iniciarPeer() {
  if (!codigo) return;
  if (typeof Peer === "undefined") { status("🔴 Sem internet"); setTimeout(iniciarPeer, 4000); return; }
  status("Conectando… (1/2)");
  const pid = "filamoto-mb-" + meuId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 16) + "-" + Math.random().toString(36).slice(2, 7);
  peer = new Peer(pid);
  peer.on("open", () => { status("Conectando ao balcão… (2/2)"); abrirConexao(); });
  peer.on("disconnected", () => { status("🔴 Reconectando…"); setTimeout(() => { if (peer && !peer.destroyed) peer.reconnect(); }, 1500); });
  peer.on("error", e => {
    log("erro peer: " + e.type + " " + e.message);
    if (e.type === "peer-unavailable") { status("🟠 Tela do balcão fechada — aguardando…"); agendar(); }
    else if (e.type === "unavailable-id") { try { peer.destroy(); } catch (x) {} setTimeout(iniciarPeer, 500); }
    else if (["network", "server-error", "socket-error", "socket-closed"].includes(e.type)) {
      status("🔴 Sem conexão — tentando…");
      try { peer.destroy(); } catch (x) {}
      setTimeout(iniciarPeer, 4000);
    } else status("🔴 Erro: " + e.type);
  });
}

function agendar() { clearTimeout(retry); retry = setTimeout(abrirConexao, 3500); }

function abrirConexao() {
  clearTimeout(retry); clearTimeout(abertoTimer);
  if (!peer || peer.destroyed) return iniciarPeer();
  if (peer.disconnected) return;
  try { conn && conn.close(); } catch (e) {}
  const c = peer.connect("filamoto-" + codigo, { reliable: true });
  conn = c; tentativas++;
  if (tentativas > 1) status("Conectando ao balcão… (tentativa " + tentativas + ")");
  setTimeout(() => { const pc = c.peerConnection; if (pc) { log("ice: " + pc.iceConnectionState); pc.addEventListener("iceconnectionstatechange", () => log("ice: " + pc.iceConnectionState)); pc.addEventListener("icecandidate", e => log("cand: " + (e.candidate ? e.candidate.type + " " + e.candidate.protocol : "fim"))); } else log("sem peerConnection"); }, 50);
  abertoTimer = setTimeout(() => { if (!c.open) { log("timeout"); try { c.close(); } catch (e) {} agendar(); } }, 25000);
  c.on("open", () => {
    clearTimeout(abertoTimer); tentativas = 0;
    status("🟢 Conectado ao balcão");
    enviar({ t: "oi", nome });
    if (pushEndpoint) enviar({ t: "push", endpoint: pushEndpoint }); else inscreverPush();
    if (querEntrar && nome) { enviar({ t: "join", nome }); querEntrar = false; }
  });
  c.on("data", receber);
  c.on("close", () => { if (conn === c) { status("🟠 Reconectando ao balcão…"); agendar(); } });
  c.on("error", () => { if (conn === c) agendar(); });
}

function enviar(m) {
  if (conn && conn.open) { try { conn.send({ ...m, id: meuId, sid, tel }); return true; } catch (e) {} }
  return false;
}

function receber(m) {
  if (!m || typeof m !== "object") return;
  if (m.t === "aviso" && typeof m.txt === "string") toast(m.txt);
  if (m.t === "st") {
    st = m;
    if (m.entrou) toast("Você entrou na fila! ✅");
    const ack = Number(LS.get("mb_ack", "0"));
    if (m.chamada && m.chamada > ack) abrirAlarme(m.chamada);
    else if (alarmeAtivo && (!m.chamada || m.chamada <= ack)) fecharAlarme(false);
    render();
  }
}

// ---------- Tela ----------
function render() {
  if (!nome) return mostrar("tela-nome");
  if (!tel) { mostrar("tela-tel"); return; }
  if (!codigo) {
    mostrar("tela-fora"); $("fora-nome").textContent = nome;
    $("fora-titulo").textContent = "Escaneie o QR Code";
    $("fora-txt").textContent = "Toque no botão abaixo e aponte para o QR Code do balcão.";
    return;
  }
  if (!st) {
    mostrar("tela-fila");
    $("pos-badge").className = "badge"; $("pos-badge").textContent = "AGUARDE";
    $("pos-num").textContent = "…";
    $("pos-txt").textContent = "Conectando ao balcão…";
    $("pos-name").textContent = nome;
    return;
  }
  if (!st.emFila) {
    mostrar("tela-fora"); $("fora-nome").textContent = nome;
    if (st.chamada) {
      $("fora-titulo").textContent = "Você foi chamado às " + hora(st.chamada);
      $("fora-txt").textContent = "Quando voltar, escaneie o QR Code de novo para entrar na fila.";
    } else {
      $("fora-titulo").textContent = "Você não está na fila";
      $("fora-txt").textContent = "Aponte a câmera do celular para o QR Code do balcão.";
    }
    $("ativar").classList.add("hidden");
    return;
  }
  mostrar("tela-fila"); renderNotif();
  $("pos-name").textContent = nome + " · entrou às " + hora(st.entrouEm);
  if (st.pausado) {
    $("pos-badge").className = "badge pause"; $("pos-badge").textContent = "PAUSADO";
    $("pos-num").textContent = "⏸";
    $("pos-txt").textContent = "O balcão pausou você na fila";
  } else {
    const pos = st.pos;
    $("pos-num").textContent = String(pos);
    const sm = document.createElement("small"); sm.textContent = "º"; $("pos-num").append(sm);
    if (pos === 1) {
      $("pos-badge").className = "badge next"; $("pos-badge").textContent = "VOCÊ É O PRÓXIMO!";
      $("pos-txt").textContent = "Você é o 1º da fila";
    } else {
      $("pos-badge").className = "badge"; $("pos-badge").textContent = "NA FILA";
      $("pos-txt").textContent = `Você é o ${pos}º da fila · ${pos - 1} na sua frente`;
    }
  }
  $("ativar").classList.toggle("hidden", audioPronto() || alarmeAtivo);
}

// ---------- Notificações (app minimizado) ----------
const temNotif = "Notification" in window && "serviceWorker" in navigator;
function pedirNotif() {
  if (temNotif && Notification.permission === "default") {
    try { Notification.requestPermission().then(() => { render(); inscreverPush(); }).catch(() => {}); } catch (e) {}
  } else inscreverPush();
}

// Inscrição de push: deixa o balcão avisar mesmo com a tela bloqueada
let pushEndpoint = "";
const b64ToBytes = s => { s = s.replace(/-/g, "+").replace(/_/g, "/"); s += "=".repeat((4 - s.length % 4) % 4); return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const mesmos = (a, b) => a && b && a.byteLength === b.byteLength && new Uint8Array(a).every((x, i) => x === b[i]);
async function inscreverPush() {
  try {
    if (!PUSH_URL || !temNotif || !("PushManager" in window) || Notification.permission !== "granted") return;
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await fetch(PUSH_URL + "/key").then(r => r.json());
    const chave = b64ToBytes(publicKey);
    let sub = await reg.pushManager.getSubscription();
    if (sub && !mesmos(sub.options && sub.options.applicationServerKey, chave)) { await sub.unsubscribe(); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: chave });
    pushEndpoint = sub.endpoint;
    // cadastra direto no servidor (o aviso chega mesmo sem conexão com o balcão)
    const k = sub.toJSON().keys || {};
    fetch(PUSH_URL + "/motoboy/registrar", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: meuId, endpoint: sub.endpoint, p256dh: k.p256dh, auth: k.auth }) }).catch(() => {});
    log("push ok");
    enviar({ t: "push", endpoint: pushEndpoint });
  } catch (e) { log("push erro: " + e.message); }
}
function avisarNotif() {
  if (!temNotif || Notification.permission !== "granted") return;
  navigator.serviceWorker.ready.then(reg => reg.showNotification("🛵 É A SUA VEZ!", {
    body: (nome ? nome + ", v" : "V") + "á até o balcão agora.",
    tag: "chamada-" + Date.now(), requireInteraction: true, silent: false,
    vibrate: [900, 250, 900, 250, 900, 250, 900],
    icon: "icons/moto-192.png", badge: "icons/moto-192.png"
  })).catch(() => {});
}
function fecharNotif() {
  if (!temNotif) return;
  navigator.serviceWorker.ready.then(reg => reg.getNotifications())
    .then(ns => ns.forEach(n => n.close())).catch(() => {});
}
function renderNotif() {
  const perm = temNotif ? Notification.permission : "denied";
  $("permitir-notif").classList.toggle("hidden", !temNotif || perm !== "default");
  $("notif-bloq").classList.toggle("hidden", !temNotif || perm !== "denied");
}
$("permitir-notif").onclick = () => pedirNotif();

// ---------- Nome ----------
$("salvar-nome").onclick = () => {
  const n = $("nome").value.trim().replace(/\s+/g, " ").slice(0, 30);
  if (n.length < 2) return toast("Digite seu nome");
  nome = n; LS.set("mb_nome", n); sid = 0; LS.set("mb_sid", "0"); LS.set("mb_semsid", "1");
  desbloquearAudio(); manterTelaAcesa(); pedirNotif();
  if (!enviar({ t: "oi", nome })) {} // nome atualizado no balcão
  if (querEntrar && enviar({ t: "join", nome })) querEntrar = false;
  render();
};
// ---------- Celular (a pizzaria liga quando for a vez) ----------
$("salvar-tel").onclick = () => {
  let d = $("tel").value.replace(/\D/g, "");
  if (d.startsWith("55") && d.length >= 12) d = d.slice(2);
  if (d.length < 10 || d.length > 11) return toast("Coloque o número com DDD, ex.: 42 99999-8888");
  tel = d; LS.set("mb_tel", d);
  enviar({ t: "oi", nome });
  render();
};
$("tel").addEventListener("keydown", e => { if (e.key === "Enter") $("salvar-tel").click(); });

// ---------- Escolher o nome na lista do Suitable ----------
let listaSuit = null, mostrarManual = false;
async function carregarSuitable() {
  if (!PUSH_URL) return;
  try {
    const d = await fetch(PUSH_URL + "/suitable/motoboys").then(r => r.ok ? r.json() : null);
    if (!d || !Array.isArray(d.motoboys) || !d.motoboys.length) return;
    listaSuit = d.motoboys.slice().sort((a, b) => String(a.nome).localeCompare(String(b.nome), "pt-BR"));
    // Quem já tinha nome mas ainda não escolheu no Suitable: pede pra escolher uma vez
    if (nome && !sid && LS.get("mb_semsid") !== "1") nome = "";
    desenharLista(); render();
  } catch (e) {}
}
function desenharLista() {
  const usarLista = listaSuit && !mostrarManual;
  $("escolher-suit").classList.toggle("hidden", !usarLista);
  $("nome-manual").classList.toggle("hidden", !!usarLista);
  if (!usarLista) return;
  const box = $("lista-suit"); box.innerHTML = "";
  for (const m of listaSuit) {
    const b = document.createElement("button");
    const repetido = listaSuit.filter(x => x.nome === m.nome).length > 1;
    b.className = "btn sec small"; b.textContent = repetido ? `${m.nome} (nº ${m.id})` : m.nome;
    b.onclick = () => {
      nome = String(m.nome).slice(0, 30); sid = Number(m.id) || 0;
      LS.set("mb_nome", nome); LS.set("mb_sid", String(sid)); LS.set("mb_semsid", "0");
      desbloquearAudio(); manterTelaAcesa(); pedirNotif();
      enviar({ t: "oi", nome });
      if (querEntrar && enviar({ t: "join", nome })) querEntrar = false;
      render();
    };
    box.append(b);
  }
}
$("nao-estou").onclick = e => { e.preventDefault(); mostrarManual = true; desenharLista(); };
carregarSuitable();

$("nome").addEventListener("keydown", e => { if (e.key === "Enter") $("salvar-nome").click(); });
$("trocar-nome").onclick = e => { e.preventDefault(); $("nome").value = nome; nome = ""; mostrarManual = false; desenharLista(); render(); };

$("btn-ativar").onclick = async () => { pedirNotif(); await desbloquearAudio(); manterTelaAcesa(); render(); };
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") { if (alarmeAtivo) avisarNotif(); return; }
  render();
  if (codigo && !(conn && conn.open)) abrirConexao();
});

// ---------- Alarme ----------
function abrirAlarme(em) {
  if (alarmeAtivo && alarmeEm === em) return;
  alarmeAtivo = true; alarmeEm = em;
  $("alarme-txt").textContent = (nome ? nome + ", v" : "V") + "á até o balcão agora" + (st && st.rota ? " · Rota " + st.rota : "");
  $("alarme").classList.remove("hidden");
  tocarAlarme();
  if (document.visibilityState !== "visible") avisarNotif();
}
function fecharAlarme(confirmar) {
  if (!alarmeAtivo) return;
  alarmeAtivo = false; pararAlarme();
  $("alarme").classList.add("hidden");
  fecharNotif();
  if (confirmar) { LS.set("mb_ack", String(alarmeEm)); enviar({ t: "ok", em: alarmeEm }); }
  render();
}
$("btn-ok").onclick = () => fecharAlarme(true);
// iPhone: ao voltar do bloqueio o som fica "travado" até um toque — qualquer toque na tela religa a sirene
async function religarSirene() {
  if (!alarmeAtivo) return;
  const antes = audioPronto();
  await desbloquearAudio();
  if (!antes && audioPronto()) tocarAlarme();
}
$("alarme").addEventListener("pointerdown", e => { if (e.target.id !== "btn-ok") religarSirene(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") religarSirene(); });

$("testar").onclick = async () => {
  await desbloquearAudio();
  tocarAlarme(); toast("Testando… (3 segundos)");
  setTimeout(pararAlarme, 3000);
};
let sairArmado = 0;
$("sair").onclick = () => {
  if (Date.now() - sairArmado > 3000) { sairArmado = Date.now(); $("sair").textContent = "Toque de novo para confirmar"; setTimeout(() => $("sair").textContent = "Sair da fila", 3000); return; }
  if (!enviar({ t: "sair" })) toast("Sem conexão com o balcão");
  $("sair").textContent = "Sair da fila";
};

// ---------- Escanear QR dentro do app (necessário no iPhone instalado) ----------
let stream = null, scanLoop = null;
const scanMsg = t => { const m = $("scan-msg"); m.textContent = t; m.classList.toggle("hidden", !t); };
function carregarJsQR() {
  return new Promise((ok, erro) => {
    if (window.jsQR) return ok();
    const sc = document.createElement("script");
    sc.src = "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js";
    sc.onload = ok; sc.onerror = erro; document.head.append(sc);
  });
}
$("abrir-scanner").onclick = async () => {
  desbloquearAudio(); pedirNotif(); scanMsg("");
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false }); }
  catch (e) { return scanMsg("Permita o uso da câmera para escanear (Ajustes do navegador → Câmera)."); }
  $("scanner").classList.remove("hidden"); $("abrir-scanner").classList.add("hidden");
  const v = $("cam"); v.srcObject = stream;
  try { await v.play(); } catch (e) {}
  let detectar;
  if ("BarcodeDetector" in window) {
    const det = new BarcodeDetector({ formats: ["qr_code"] });
    detectar = async () => { const r = await det.detect(v); return r[0] && r[0].rawValue; };
  } else {
    try { await carregarJsQR(); } catch (e) { fecharScanner(); return scanMsg("Sem internet para abrir o leitor."); }
    const cv = document.createElement("canvas"), cx = cv.getContext("2d", { willReadFrequently: true });
    detectar = async () => {
      if (!v.videoWidth) return null;
      const w = 480, h = Math.round(v.videoHeight * 480 / v.videoWidth);
      cv.width = w; cv.height = h; cx.drawImage(v, 0, 0, w, h);
      const r = window.jsQR(cx.getImageData(0, 0, w, h).data, w, h);
      return r && r.data;
    };
  }
  scanLoop = setInterval(async () => {
    let txt = null;
    try { txt = await detectar(); } catch (e) {}
    if (!txt) return;
    let c = "";
    try { c = new URL(txt).hash.slice(1); } catch (e) {}
    fecharScanner();
    if (!/^[a-z0-9]{6,24}$/.test(c)) return scanMsg("Esse não é o QR Code da fila.");
    const mudou = c !== codigo;
    codigo = c; LS.set("mb_cod", c); querEntrar = true; st = null; render();
    if (mudou || !peer || peer.destroyed) { try { peer && peer.destroy(); } catch (e) {} iniciarPeer(); }
    else if (conn && conn.open) { enviar({ t: "join", nome }); querEntrar = false; }
    else abrirConexao();
  }, 300);
};
function fecharScanner() {
  clearInterval(scanLoop);
  if (stream) stream.getTracks().forEach(t => t.stop());
  stream = null;
  $("scanner").classList.add("hidden"); $("abrir-scanner").classList.remove("hidden");
}
$("fechar-scanner").onclick = fecharScanner;

render();
iniciarPeer();
if (nome) setTimeout(inscreverPush, 1500);
