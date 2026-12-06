// Som de sirene alto (Web Audio) + vibração. Precisa de um toque do usuário antes.
let ctx = null, master = null, osc = null, timer = null, vibTimer = null;

export function audioPronto() { return !!ctx && ctx.state === "running"; }

export async function desbloquearAudio() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10; comp.ratio.value = 4;
    master = ctx.createGain(); master.gain.value = 1;
    master.connect(comp); comp.connect(ctx.destination);
  }
  if (ctx.state !== "running") { try { await ctx.resume(); } catch (e) {} }
  // toque silencioso para "acordar" o áudio
  const o = ctx.createOscillator(), g = ctx.createGain();
  g.gain.value = 0.0001; o.connect(g); g.connect(ctx.destination);
  o.start(); o.stop(ctx.currentTime + 0.05);
  return audioPronto();
}

function agendarSirene() {
  const t0 = ctx.currentTime;
  for (let i = 0; i < 120; i++) {
    const t = t0 + i * 0.4;
    osc.frequency.setValueAtTime(i % 2 ? 1400 : 950, t);
  }
}

export function tocarAlarme() {
  pararAlarme();
  if (ctx) {
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    osc = ctx.createOscillator();
    osc.type = "square";
    const g = ctx.createGain(); g.gain.value = 0.9;
    osc.connect(g); g.connect(master);
    agendarSirene();
    osc.start();
    timer = setInterval(() => { if (osc) { osc.frequency.cancelScheduledValues(ctx.currentTime); agendarSirene(); } }, 40000);
  }
  const vib = () => { try { navigator.vibrate && navigator.vibrate([900, 250, 900, 250, 900, 600]); } catch (e) {} };
  vib(); vibTimer = setInterval(vib, 4000);
}

export function pararAlarme() {
  if (osc) { try { osc.stop(); } catch (e) {} osc.disconnect(); osc = null; }
  clearInterval(timer); clearInterval(vibTimer); timer = vibTimer = null;
  try { navigator.vibrate && navigator.vibrate(0); } catch (e) {}
}

// "Plim" curto (usado na tela do balcão quando alguém entra)
export function plim() {
  if (!audioPronto()) return;
  [880, 1320].forEach((f, i) => {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = "sine"; o.frequency.value = f;
    const t = ctx.currentTime + i * 0.15;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.5, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    o.connect(g); g.connect(master); o.start(t); o.stop(t + 0.4);
  });
}

// Mantém a tela acesa
let wakeLock = null;
export async function manterTelaAcesa() {
  try {
    if ("wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
    }
  } catch (e) {}
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && wakeLock !== null) manterTelaAcesa();
});
