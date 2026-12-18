// Battleship (Schiffe versenken) für den Mehrspieler-Hub — zu zweit, jede Seite hält ihre Flotte geheim.
// Die Spiellogik und die ganze Oberfläche liegen in games/battleship.js (Factory `createBattleship`);
// hier wird sie nur in den Rahmen des Hubs gehängt. Nachrichten: "bs" (ready / start / shot / res / rematch).

import { shell } from "../hub-kit.js";

const SRC = new URL("../games/battleship.js", import.meta.url).href;

function load(src) {
  return new Promise((res, rej) => {
    const s = document.createElement("script");
    s.src = src; s.onload = res; s.onerror = () => rej(new Error("failed " + src));
    document.head.appendChild(s);
  });
}

// Verbindungsschicht um den Hub-ctx: Wiederholung verlorener Nachrichten (shot/res/ready/start) und Neuabgleich nach
// einem Reconnect. Die Flotte liegt privat im Spielobjekt und überlebt einen Remount nicht – der wieder eingestiegene Client
// meldet sich deshalb mit "lost"; der Gegner setzt auf eine frische Aufstellung (Revanche) zurück und nennt die neue
// Runde ("align"), auf die der Rückkehrer seine Rundenzählung verschiebt. Das Spiel selbst bleibt unverändert.
function makeNet(ctx) {
  const handlers = [], leaveHandlers = [];
  const timers = new Set();
  const resCache = new Map();          // "r:x:y" -> Antwort (idempotent: wiederholter Schuss bekommt dieselbe Antwort)
  const pending = {};                  // ready / start / shot -> { wire, n, t }
  const nonce = Math.random().toString(36).slice(2, 8);
  let off = 0;                         // Rundenversatz zwischen eigenem Spiel und Leitung
  let curR = null;                     // aktuelle Runde im Rahmen des eigenen Spiels
  const saved = ctx.resumed && ctx.persisted ? ctx.persisted() : null;
  const restored = !!(saved && saved.g);        // der Spielstand ließ sich wiederherstellen → kein "lost"/Revanche nötig
  let snap = null;
  if (restored) {
    off = Number.isInteger(saved.off) ? saved.off : 0;
    curR = typeof saved.curR === "number" ? saved.curR : null;
    for (const [k, w] of saved.res || []) resCache.set(k, w);
  }
  const writeP = () => { if (ctx.persist) { try { ctx.persist({ g: snap, off, curR, res: [...resCache] }); } catch {} } };
  let aligned = !ctx.resumed || restored, held = [], lostTimer = 0, lastAlign = null;

  const wireSend = (wire) => { try { return ctx.send("bs", wire); } catch { return false; } };
  const track = (r) => { if (typeof r === "number" && (curR === null || r > curR)) curR = r; };
  const stopRetry = (...ks) => { for (const k of ks) if (pending[k]) { clearInterval(pending[k].t); timers.delete(pending[k].t); delete pending[k]; } };
  const retry = (k, wire, ms = 3000, max = 15) => {
    stopRetry(k);
    const p = pending[k] = { wire, n: 0, t: 0 };
    p.t = setInterval(() => { if (++p.n > max) { stopRetry(k); return; } if (ctx.connected !== false) wireSend(wire); }, ms);
    timers.add(p.t);
  };
  const resetAll = () => { stopRetry("ready", "start", "shot"); resCache.clear(); };

  function out(d) {                                     // Spiel -> Leitung
    const wire = { ...d, r: typeof d.r === "number" ? d.r + off : d.r };
    track(d.r);
    if (d.t === "ready") retry("ready", wire);
    else if (d.t === "start") { stopRetry("ready"); retry("start", wire); }
    else if (d.t === "shot") retry("shot", wire);
    else if (d.t === "res") { resCache.set(`${wire.r}:${d.x}:${d.y}`, wire); writeP(); }
    else if (d.t === "rematch") { resetAll(); curR = d.r + 1; }
    return wireSend(wire);
  }

  function flush() {
    aligned = true; clearInterval(lostTimer); timers.delete(lostTimer);
    for (const d of held.splice(0)) out(d);
  }

  function deliver(msg) { for (const h of handlers.slice()) { try { h(msg); } catch (e) { console.error(e); } } }

  function inbound({ from, data, ...rest }) {
    if (!data || typeof data !== "object") return;
    if (data.t === "align") {                           // wir sind der Rückkehrer: Rundenzählung angleichen
      if (aligned || data.n !== nonce) return;
      off = Number.isInteger(data.r) ? data.r : 0;
      flush();
      return;
    }
    if (data.t === "lost") {                            // der Gegner ist mit leerem Spiel zurück
      if (lastAlign && lastAlign.n === data.n) { wireSend(lastAlign.msg); return; }   // Wiederholung: gleiche Antwort
      resetAll();
      if (curR !== null) deliver({ from, data: { t: "rematch", r: curR }, ...rest });   // Spiel startet frische Aufstellung
      if (curR !== null) curR += 1;                     // nach der Revanche gilt die nächste Runde
      const msg = { t: "align", n: data.n, r: curR === null ? null : curR + off };
      lastAlign = { n: data.n, msg };
      wireSend(msg);
      return;
    }
    const d = { ...data, r: typeof data.r === "number" ? data.r - off : data.r };
    const key = `${data.r}:${d.x}:${d.y}`;
    if (d.t === "shot" && resCache.has(key)) { wireSend(resCache.get(key)); return; }    // schon beantwortet -> gleiche Antwort
    if (d.t === "ready" && pending.start && pending.start.wire.r === data.r) wireSend(pending.start.wire);   // start ging verloren
    if (d.t === "start") stopRetry("ready");
    if (d.t === "shot" || d.t === "res") stopRetry("ready", "start");
    if (d.t === "res" && pending.shot && pending.shot.wire.x === d.x && pending.shot.wire.y === d.y) stopRetry("shot");
    if (d.t === "rematch") { resetAll(); track(d.r + 1); } else track(d.r);
    deliver({ from, data: d, ...rest });
  }

  const net = Object.create(ctx);
  net.persist = (g) => { snap = g; writeP(); };            // das Spiel sichert hier seinen Stand
  net.persisted = () => (restored ? saved.g : null);
  net.send = (type, data, to) => {
    if (type !== "bs") return ctx.send(type, data, to);
    if (!aligned) { held.push(data); return true; }
    return out(data);
  };
  net.onMessage = (type, fn) => {
    if (type !== "bs") return ctx.onMessage(type, fn);
    handlers.push(fn);
    return () => { const i = handlers.indexOf(fn); if (i >= 0) handlers.splice(i, 1); };
  };
  ctx.onMessage("bs", inbound);
  net.start = () => {                                   // nach go(): Rückkehrer meldet sich beim Gegner
    if (aligned) return;
    let n = 0;
    const ping = () => { if (aligned || ++n > 10) { flush(); return; } wireSend({ t: "lost", n: nonce }); };
    ping();
    lostTimer = setInterval(ping, 1500);
    timers.add(lostTimer);
  };
  net.destroy = () => { for (const t of timers) { clearInterval(t); } timers.clear(); handlers.length = 0; };
  return net;
}

export default {
  min: 2, max: 2,

  async mount(ctx) {
    const kit = shell(ctx, { title: "Schiffe versenken" });
    window.__BATTLESHIP_HUB__ = true;                        // kein Solo-Start beim Laden des Skripts
    if (!window.createBattleship) await load(SRC);
    const net = makeNet(ctx);
    const game = window.createBattleship({ root: kit.body, net });
    return {
      go: () => { game.go(); net.start(); },
      destroy: () => { net.destroy(); game.destroy(); },
    };
  },
};
