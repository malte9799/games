// Click race for the multiplayer hub: everybody clicks for 15 seconds, most clicks win.
// Shows the go() hook (all clients start at the same moment) and the "host announces the result" pattern.

import { shell } from "../hub-kit.js";
const DURATION = 15, esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export default {
  min: 2, max: 6,

  mount(ctx) {
    const kit = shell(ctx, { title: "Klick-Rennen" }), root = kit.body;
    const score = Object.fromEntries(ctx.players.map((p) => [p.id, 0]));
    const names = Object.fromEntries(ctx.players.map((p) => [p.id, p.name]));
    let phase = "wait", left = DURATION, tick = 0, result = null, t0 = 0, sendT = 0, sendAt = 0;
    const sendScore = () => { sendAt = Date.now(); clearTimeout(sendT); sendT = 0; ctx.send("score", score[ctx.me.id]); };
    const sendThrottled = () => {                              // at most one message per 100 ms, the last click always goes out
      const wait = 100 - (Date.now() - sendAt);
      if (wait <= 0) sendScore(); else if (!sendT) sendT = setTimeout(sendScore, wait);
    };

    root.innerHTML = `<div class="cr"><div class="cr-clock">–</div><button class="primary cr-btn" disabled>Warte auf die anderen …</button><ol class="cr-board"></ol><div class="cr-note"></div></div>`;
    const clock = root.querySelector(".cr-clock"), btn = root.querySelector(".cr-btn"), ol = root.querySelector(".cr-board"), note = root.querySelector(".cr-note");

    const save = () => { try { ctx.persist({ score, names, t0, result, phase }); } catch (e) { /* storage full */ } };
    function render() {
      save();
      const rows = Object.keys(score).sort((a, b) => score[b] - score[a]);
      ol.innerHTML = rows.map((id) => `<li class="${id === ctx.me.id ? "me" : ""}"><span>${esc(names[id])}${id === ctx.me.id ? " (du)" : ""}</span><b>${score[id]}</b></li>`).join("");
      clock.textContent = phase === "wait" ? "–" : phase === "over" ? "Zeit!" : left + " s";
      btn.disabled = phase !== "run";
      btn.textContent = phase === "wait" ? "Warte auf die anderen …" : phase === "run" ? "Klick!" : "Vorbei";
      note.innerHTML = result ? `<b>${esc(names[result.winner])}</b> gewinnt mit ${score[result.winner]} Klicks.` : "";
    }

    btn.addEventListener("pointerdown", () => { if (phase !== "run") return; score[ctx.me.id]++; sendThrottled(); render(); });
    ctx.onMessage("score", ({ from, data }) => {
      if (!(from in score) || !Number.isFinite(data)) return;
      const cap = Math.ceil((Math.min(t0 ? Date.now() - t0 : 0, DURATION * 1000) + 1500) / 1000) * 20;   // forged scores: at most 20 clicks per second
      score[from] = Math.max(score[from], Math.min(data | 0, cap)); render();
    });
    ctx.onMessage("hello", ({ from }) => { if (ctx.isHost) ctx.send("sync", { score, left, result, phase, names }, from); });
    ctx.onMessage("sync", ({ from, data }) => {                // a resumed guest catches up with the host's round
      if (from !== ctx.hostId || !data || !data.score) return;
      for (const id in data.score) { if (!(id in score)) { score[id] = 0; names[id] = (data.names && data.names[id]) || "Spieler"; } score[id] = Math.max(score[id], data.score[id] | 0); }
      if (data.phase === "over" || data.result) { clearInterval(tick); phase = "over"; if (data.result) result = { winner: data.result.winner }; }
      else if (phase === "wait") { t0 = Date.now() - (DURATION - (data.left | 0)) * 1000; startClock(); }
      render();
    });
    ctx.onMessage("result", ({ from, data }) => {                 // the host's table is the official one
      if (from !== ctx.hostId || !data || !data.score) return;
      for (const id in data.score) if (id in score) score[id] = data.score[id] | 0;
      phase = "over"; result = { winner: data.winner }; render();
    });
    ctx.onEvent("leave", ({ id }) => { if (phase === "run" || phase === "wait") { delete score[id]; render(); } });
    ctx.onEvent("join", (p) => { if (!(p.id in score)) score[p.id] = 0; names[p.id] = p.name; render(); });
    ctx.onEvent("host", ({ you }) => { if (you && phase === "over" && !result) setTimeout(announce, 1200); });   // the old host dropped before announcing

    return {
      resync(to) { ctx.send("sync", { score, left, result, phase, names }, to); },
      go() {                                                     // called on every client at the same time
        if (ctx.resumed && !ctx.isHost) { ctx.send("hello", null, ctx.hostId); return; }   // wait for the host's sync instead of restarting
        const p = ctx.resumed && ctx.isHost && ctx.persisted();   // a reloaded host continues the same round
        if (p && p.score && p.t0) {
          for (const id in p.score) if (id in score) score[id] = Math.max(score[id], p.score[id] | 0);
          t0 = p.t0; left = Math.max(0, DURATION - Math.floor((Date.now() - t0) / 1000));
          if (p.result) { result = p.result; phase = "over"; render(); } else if (p.phase === "over" || Date.now() - t0 >= DURATION * 1000) { phase = "over"; render(); setTimeout(announce, 1200); } else startClock();
          ctx.send("sync", { score, left, result, phase, names });
          return;
        }
        t0 = Date.now(); left = DURATION; startClock();
      },
      destroy() { clearInterval(tick); clearTimeout(sendT); },
    };

    function startClock() {
      phase = "run"; clearInterval(tick);
      tick = setInterval(() => {
        left = Math.max(0, DURATION - Math.floor((Date.now() - t0) / 1000));
        if (Date.now() - t0 >= DURATION * 1000) {
          clearInterval(tick); phase = "over"; sendScore();
          if (ctx.isHost) setTimeout(announce, 1200);           // give the last clicks a moment to arrive
        }
        render();
      }, 200);
      render();
    }

    function announce() {
      if (result) return;
      const winner = Object.keys(score).sort((a, b) => score[b] - score[a])[0];
      result = { winner }; ctx.send("result", { score, winner }); render();
    }
  },
};
