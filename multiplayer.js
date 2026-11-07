// Multiplayer hub — one room per page, usable by every game.
//
// Players meet in a room (5-letter code); every browser holds one WebSocket to our own relay
// (server/, Cloudflare Durable Objects) which forwards the messages. Loaded by index.html next to game.js; it does nothing (and
// loads nothing) until a game or the lobby window calls host() / join().
//
//   Multiplayer.host({ name })            -> Promise<state>   open a new room, you are the host
//   Multiplayer.join(code, { name })      -> Promise<state>   join a room by its code
//   Multiplayer.leave()                                       leave the room
//   Multiplayer.send(type, data, toId?)                       message to everybody (or to one player)
//   Multiplayer.on(event, fn) -> off()                        events, see README.md
//   Multiplayer.start(opts?) / endGame() / setGame(id)        host: start the game, back to the lobby
//   Multiplayer.state / players / me / isHost / roomUrl()     read the current room
//   Multiplayer.openUI() / closeUI() / mountButton(el)        the shared lobby window with QR code
//
// Full reference: games/README.md → "Multiplayer".
(function () {
  "use strict";

  // Own room relay (server/, Cloudflare Durable Objects). Local development uses `pnpm dev` in server/ on port 8787.
  // tried in order: the first one that answers wins (the workers.dev address is the fallback if the custom domain is not reachable)
  const RELAY_URLS = (location.hostname === "localhost" || location.hostname === "127.0.0.1")
    ? ["ws://localhost:8787/ws"]
    : ["wss://rooms.maltee.dev/ws", "wss://games-rooms.malte9799.workers.dev/ws"];
  const QR_LIB = "vendor/qrcode.min.js";
  const APP_ID = "malte9799-games";
  const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const CODE_LEN = 5;

  // ---- text (German first; English kept for later) ----
  const TXT = {
    de: {
      title: "Mehrspieler", sub: "Bis zu {max} Freunde – ohne Konto, direkte Verbindung.", yourName: "Dein Name", player: "Spieler",
      create: "Raum erstellen", join: "Beitreten", or: "oder", hostT: "Neuen Raum öffnen", hostS: "Du bekommst Code, Link und QR-Code zum Einladen.",
      joinT: "Mit Code beitreten", roomCode: "Raumcode", copyLink: "Einladungslink kopieren", copied: "Link kopiert!", share: "Teilen …", shareText: "Komm in meinen Raum ({code})",
      players: "Spieler", start: "Spiel starten", pick: "Spiel auswählen", needMore: "Warte auf weitere Spieler …", tooMany: "Zu viele Spieler für dieses Spiel (max. {n}).", waitHost: "Warte auf den Start durch den Host …",
      connecting: "Verbinde …", leave: "Raum verlassen", you: "du", host: "Host", game: "Spiel",
      full: "Der Raum ist voll oder das Spiel läuft schon.", noRoom: "Kein Raum mit diesem Code gefunden.",
      netFail: "Verbindung fehlgeschlagen. Prüfe deine Internetverbindung.", hostLeft: "Der Host hat den Raum verlassen.", kicked: "Der Host hat dich aus dem Raum entfernt.", kick: "Entfernen",
      qrShow: "QR-Code anzeigen", qrHide: "QR-Code ausblenden", qrTitle: "Mitspieler einladen", qrHint: "QR-Code scannen – öffnet direkt diesen Raum", close: "Schließen", button: "Mehrspieler",
      reconnecting: "Verbindung unterbrochen – verbinde neu …", syncing: "Synchronisiere …", reconnect: "Neu verbinden", lostT: "Verbindung verloren", lostS: "Dein Platz im Raum {code} bleibt erhalten.", inGame: "Spiel läuft", back: "Zurück zur Lobby", lobbyBtn: "Lobby", profileT: "Profil", avatar: "Avatar", color: "Hintergrund", saveProfile: "Speichern", saved: "Gespeichert ✓",
    },
    en: {
      title: "Multiplayer", sub: "Up to {max} friends — no account, direct connection.", yourName: "Your name", player: "Player",
      create: "Create room", join: "Join", or: "or", hostT: "Open a new room", hostS: "You get a code, a link and a QR code to invite friends.",
      joinT: "Join with a code", roomCode: "Room code", copyLink: "Copy invite link", copied: "Link copied!", share: "Share…", shareText: "Join my room ({code})",
      players: "Players", start: "Start game", pick: "Choose game", needMore: "Waiting for more players…", tooMany: "Too many players for this game (max {n}).", waitHost: "Waiting for the host to start…",
      connecting: "Connecting…", leave: "Leave room", you: "you", host: "host", game: "Game",
      full: "That room is full or already playing.", noRoom: "No room found with that code.",
      netFail: "Couldn't connect. Check your internet connection.", hostLeft: "The host left the room.", kicked: "The host removed you from the room.", kick: "Remove",
      qrShow: "Show QR code", qrHide: "Hide QR code", qrTitle: "Invite players", qrHint: "Scan the QR code — it opens this room directly", close: "Close", button: "Multiplayer",
      reconnecting: "Connection lost – reconnecting …", syncing: "Syncing …", reconnect: "Reconnect", lostT: "Connection lost", lostS: "Your seat in room {code} is kept.", inGame: "Game running", back: "Back to lobby", lobbyBtn: "Lobby", profileT: "Profile", avatar: "Avatar", color: "Background", saveProfile: "Save", saved: "Saved ✓",
    },
  };

  // ---- configuration (games may override via configure()) ----
  const cfg = { lang: "de", game: null, min: 2, max: 6, gameMax: null, gameParam: true, lobbyStart: true, appId: APP_ID, nameKey: "mp_name" };

  const t = (k, vars) => {
    let s = (TXT[cfg.lang] || TXT.de)[k] ?? TXT.de[k] ?? k;
    if (vars) for (const v in vars) s = s.replace("{" + v + "}", vars[v]);
    return s;
  };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const cleanName = (n) => String(n || "").trim().slice(0, 12) || t("player");
  const makeCode = () => { let c = ""; for (let i = 0; i < CODE_LEN; i++) c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]; return c; };
  // avatars: PNG files in /avatar/ (replaces emoji)
  const AVATAR_FILES = ["avatar_001.png", "avatar_002.png", "avatar_003.png", "avatar_004.png", "avatar_005.png", "avatar_006.png", "avatar_007.png", "avatar_008.png", "avatar_009.png", "avatar_010.png", "avatar_011.png", "avatar_012.png", "avatar_013.png", "avatar_014.png", "avatar_015.png", "avatar_016.png", "avatar_017.png", "avatar_018.png", "avatar_019.png", "avatar_020.png", "avatar_021.png", "avatar_022.png", "avatar_023.png", "avatar_024.png", "avatar_025.png", "avatar_026.png", "avatar_027.png", "avatar_028.png", "avatar_029.png", "avatar_030.png", "avatar_031.png", "avatar_032.png", "avatar_033.png", "avatar_034.png", "avatar_035.png", "avatar_036.png", "avatar_037.png", "avatar_038.png", "avatar_039.png", "avatar_040.png", "avatar_041.png", "avatar_042.png", "avatar_043.png", "avatar_044.png", "avatar_045.png", "avatar_046.png", "avatar_047.png", "avatar_048.png", "avatar_049.png", "avatar_050.png", "avatar_051.png", "avatar_052.png", "avatar_053.png", "avatar_054.png", "avatar_055.png", "avatar_056.png", "avatar_057.png", "avatar_058.png", "avatar_059.png", "avatar_060.png", "avatar_061.png", "avatar_062.png", "avatar_063.png", "avatar_064.png", "avatar_065.png", "avatar_066.png", "avatar_067.png", "avatar_068.png", "avatar_069.png", "avatar_070.png", "avatar_071.png", "avatar_072.png", "avatar_073.png", "avatar_074.png", "avatar_075.png", "avatar_076.png", "avatar_077.png", "avatar_078.png", "avatar_079.png", "avatar_080.png", "avatar_081.png", "avatar_082.png", "avatar_083.png", "avatar_084.png", "avatar_085.png", "avatar_086.png", "avatar_087.png", "avatar_088.png", "avatar_089.png", "avatar_090.png", "avatar_091.png", "avatar_092.png", "avatar_093.png", "avatar_094.png", "avatar_095.png", "avatar_096.png", "avatar_097.png", "avatar_098.png", "avatar_099.png", "avatar_100.png"];
  const AVATAR_KEY = "mp_avatar";
  const cleanAvatar = (a) => (AVATAR_FILES.includes(a) ? a : "");
  // accessories removed: only avatar selection remains
  const ACCESSORY_FILES = [];
  const ACCESSORY_KEY = "mp_accessory";
  const cleanAccessory = (a) => "";
  // background colours for the avatar circle
  const COLORS = ["#f87171", "#fb923c", "#facc15", "#4ade80", "#2dd4bf", "#60a5fa", "#a78bfa", "#f472b6"];
  const COLOR_KEY = "mp_color";
  const cleanColor = (c) => (COLORS.includes(c) ? c : "");
  const cleanPlayers = (a) => (Array.isArray(a) ? a.slice(0, 12).map((p) => ({ id: String(p.id), name: cleanName(p.name), avatar: cleanAvatar(p.avatar), accessory: cleanAccessory(p.accessory), color: cleanColor(p.color) })) : []);

  const myColor = () => {
    const s = store.get(COLOR_KEY);
    if (COLORS.includes(s)) return s;
    const r = COLORS[Math.floor(Math.random() * COLORS.length)];
    store.set(COLOR_KEY, r);
    return r;
  };
  const myAvatar = () => {
    const s = store.get(AVATAR_KEY);
    if (AVATAR_FILES.includes(s)) return s;
    const r = AVATAR_FILES[Math.floor(Math.random() * AVATAR_FILES.length)];
    store.set(AVATAR_KEY, r);
    return r;
  };
  const myAccessory = () => "";
  const store = {
    get: (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };

  // ---- avatar rendering (single image, no accessories) ----
  const COMP_CACHE = new Map();
  const compHtml = (av, acc, size, color) => {
    const key = (av || "") + "|" + size + "|" + (color || "");
    if (COMP_CACHE.has(key)) return COMP_CACHE.get(key);
    const c = color && COLORS.includes(color) ? color : (COLORS[0] || "");
    const bg = c ? "background:" + c + ";" : "";
    const html = av
      ? `<span class="mp-av-comp" style="width:${size}px;height:${size}px;display:inline-block;position:relative;">
      <span style="position:absolute;inset:0;border-radius:50%;${bg}"></span>
      <img src="/avatar/${esc(av)}" style="position:relative;width:100%;height:100%;object-fit:contain;display:block;" alt="" />
    </span>`
      : `<span class="mp-av-comp" style="width:${size}px;height:${size}px;display:inline-block;position:relative;">
      <span style="position:absolute;inset:0;border-radius:50%;${bg}"></span>
    </span>`;
    COMP_CACHE.set(key, html);
    return html;
  };

  // Room session cache: the room survives a page reload in the same tab (sessionStorage, so it ends with the tab
  // and after SESSION_TTL without activity). Only the room code, the name and the seat token are kept.
  const SESSION_KEY = "mp_session", SESSION_TTL = 2 * 60 * 60 * 1000, RESUME_WAIT = 8000;
  const HOST_WAIT = 8000;                         // a running game waits this long for a host that dropped unexpectedly before electing a new one
  const GRACE_MS = 20000;                          // a player who drops out of a running game keeps the seat this long (reload, flaky network)
  const keep = {
    get() {
      try {
        const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null");
        return s && s.code && s.token && Date.now() - s.at < SESSION_TTL ? s : null;
      } catch { return null; }
    },
    set(v) { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(v)); } catch {} },
    clear() { try { sessionStorage.removeItem(SESSION_KEY); } catch {} },
  };
  const makeToken = () => Math.random().toString(36).slice(2, 12) + Date.now().toString(36);

  // ---- state ----
  // R is the room we are in (null when not in one):
  //   { code, selfId, token, name, hostId, status: "connecting"|"lobby"|"playing", game, options, players: [{ id, name }], max }
  // Player ids are the seat tokens (stable across reloads), NOT the connection ids, which change on every page load.
  // tokenPeer / peerTok map between a seat token and the peer it currently talks through.
  let R = null;
  let net = null;                                  // { send(msg, peerId?), leave(), selfId }
  let tokenPeer = new Map();                       // seat token -> peer id
  let peerTok = new Map();                         // peer id -> seat token
  let hostWait = 0;                                // timer: the host dropped mid-game, give it HOST_WAIT to come back before the role moves on
  let graceTimers = new Map();                     // seat token -> timer that finally removes a player who dropped out of a game
  let connectTimer = 0;
  // reconnect: an unexpected drop keeps the room (same seat token), retries with backoff and re-syncs after the new socket is up
  const RECONNECT_MS = 60000;                      // give up after this long (the session is kept: "Neu verbinden")
  const RETRY_DELAYS = [0, 500, 1000, 2000, 4000, 8000];
  const SETTLE_MS = 2500;                          // after the new socket opened: listen for everybody's "hi"/"lobby" before announcing anything
  const HB_IDLE = 10000, HB_DEAD = 4000;           // idle this long -> ping ourselves through the relay; no frame within HB_DEAD -> dead
  let retryTimer = 0, settleTimer = 0, attemptN = 0;
  let session = 0;                                 // bumps on every host()/join()/leave(), so stale async work can bail out
  let lastError = "";
  const listeners = {};

  function on(ev, fn) {
    (listeners[ev] || (listeners[ev] = new Set())).add(fn);
    return () => listeners[ev].delete(fn);
  }
  function emit(ev, data) {
    for (const fn of [...(listeners[ev] || [])]) { try { fn(data); } catch (e) { console.error("[Multiplayer] listener for '" + ev + "' failed", e); } }
    for (const fn of [...(listeners["*"] || [])]) { try { fn(ev, data); } catch (e) { console.error(e); } }
  }

  const snapshot = () => R && {
    code: R.code, selfId: R.selfId, hostId: R.hostId, isHost: R.hostId === R.selfId, status: R.status,
    game: R.game, options: R.options, max: R.max, min: cfg.min, reconnecting: !!(R.down || R.resync),
    players: R.players.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar || "", accessory: p.accessory || "", color: p.color || "", host: p.id === R.hostId, you: p.id === R.selfId, away: graceTimers.has(p.id) })),
  };

  // ---- connection ----
  async function netOpen(code, token, my) {
    // WebSocket to our own room server (server/src/index.js): one connection per player, the server forwards.
    // It replaces the WebRTC mesh over public Nostr relays, which failed between players behind NATs.
    const dial = (url) => new Promise((resolve, reject) => {
      const ws = new WebSocket(`${url}?room=${encodeURIComponent(code)}`);
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error("relay timeout")); }, 6000);
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.k === "welcome") { clearTimeout(timer); resolve({ ws, ready: m }); }
        if (m.k === "full") { clearTimeout(timer); try { ws.close(); } catch {} reject(new Error("full")); }
      };
      ws.onerror = () => { clearTimeout(timer); reject(new Error("relay unreachable")); };
      ws.onclose = () => { clearTimeout(timer); reject(new Error("relay closed")); };
    });
    let ws = null, ready = null, lastErr = null;
    for (const url of RELAY_URLS) {
      try { ({ ws, ready } = await dial(url)); break; } catch (e) { lastErr = e; if (e.message === "full") break; }
    }
    if (!ws) throw lastErr || new Error("no relay");
    // the user left / switched room while we were dialing: never let this socket become `net`
    if (my !== session) { try { ws.close(); } catch {} throw new Error("stale"); }
    // messages of a room we already left (kept open for a moment, see leave()) are ignored: net no longer points at it
    let mine = null;
    let lastRx = Date.now(), pingAt = 0, hb = 0, silentUntil = 0;
    const sendRaw = (obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
    // every message says who sent it (f = seat token), so the receiver knows the sender without a handshake
    const send = (msg, peer) => sendRaw({ k: "msg", to: peer || undefined, d: { ...msg, f: token } });
    const introduce = (peer) => {
      if (!R || net !== mine) return;
      send({ t: "hi" }, peer);                                   // introduce ourselves, so both sides know each other's token
      if (R.hostId === R.selfId) { if (R.status !== "connecting" && !R.resync) send(wireLobby(), peer); }   // a stale host stays silent until it has listened
      // a guest introduces itself to everybody it meets; the host answers by sending the player list
      else if (R.status === "connecting") send({ t: "hello", name: R.name, avatar: R.avatar, accessory: R.accessory, color: R.color }, peer);
    };
    const handler = (m, peer) => { if (mine && net === mine) onWire(m, peer); };
    ws.onmessage = (ev) => {
      if (silentUntil > Date.now()) return;                       // debug: pretend the socket is half-open
      lastRx = Date.now();                                         // every frame is a sign of life
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (!mine || net !== mine) return;
      if (m.k === "msg" && m.from === ready.id) return;            // our own heartbeat echo: never hand it to onWire
      if (m.k === "msg") handler(m.d, m.from);
      else if (m.k === "join") introduce(m.id);
      else if (m.k === "leave") onPeerLeave(m.id);
    };
    // the relay dropped us while we are still in the room (not a deliberate leave, those reset net first)
    ws.onclose = () => lost(mine, "close");
    ws.onerror = () => {};
    const kill = () => { clearInterval(hb); ws.onmessage = ws.onclose = ws.onerror = null; try { ws.close(); } catch {} };
    const ping = () => sendRaw({ k: "msg", to: ready.id, d: { t: "ping" } });   // addressed to ourselves: the relay echoes it back
    mine = {
      send, selfId: ready.id, kill,
      leave: () => { clearInterval(hb); try { ws.close(1000, "left"); } catch {} },
      probe: () => { if (!pingAt) { pingAt = Date.now() - (HB_DEAD - 2500); ping(); } },       // dead after about 2.5 s without any frame
      dropTest: () => { try { ws.close(4000, "test"); } catch {} },
      silence: (ms) => { silentUntil = Date.now() + ms; },
    };
    net = mine;
    hb = setInterval(() => {
      if (net !== mine) return clearInterval(hb);
      const now = Date.now();
      if (pingAt && lastRx >= pingAt) pingAt = 0;
      if (pingAt && now - pingAt > HB_DEAD) return lost(mine, "timeout");
      if (!pingAt && now - lastRx > HB_IDLE) { pingAt = now; ping(); }
    }, 2000);
    for (const p of ready.peers) introduce(p);                   // everybody already in the room
    return net;
  }

  function wipe() {
    clearTimeout(connectTimer); clearTimeout(retryTimer); clearTimeout(settleTimer); settleTimer = 0;
    clearTimeout(hostWait); hostWait = 0;
    for (const tm of graceTimers.values()) clearTimeout(tm);
    graceTimers = new Map();
    if (net) net.leave();
    tokenPeer = new Map(); peerTok = new Map();
    R = null; net = null;
    keep.clear();
  }

  function fail(msg) {
    session++;
    const had = !!R;
    wipe(); lastError = msg;
    if (had) emit("close", { reason: "error", message: msg });
    emit("error", { message: msg });
    ui.render();
  }

  /** like fail(), but the seat can still be resumed ("Neu verbinden"): used when the network is gone, not when the room refused us */
  function lose(msg) {
    session++;
    const saved = keep.get();
    const had = !!R;
    wipe();
    if (saved) keep.set({ ...saved, at: Date.now() });
    lastError = msg;
    if (had) { emit("lost", { message: msg }); emit("close", { reason: "error", message: msg, resumable: !!saved }); }
    emit("error", { message: msg });
    ui.render();
  }

  // the socket died while we are in the room (relay restart, network change, sleep, half-open link found by the heartbeat)
  function lost(mine, why) {
    if (net !== mine || !R) return;                              // idempotent: onclose and the heartbeat can both fire
    mine.kill(); net = null;
    if (R.status === "connecting") return lose(t("netFail"));
    if (!R.down) { R.down = true; R.downAt = Date.now(); R.wasHost = R.wasHost || R.hostId === R.selfId; attemptN = 0; }
    R.resync = true;
    R.dialing = false;
    clearTimeout(hostWait); hostWait = 0;                         // we are the ones who are away: the sweep after the reconnect decides
    for (const tm of graceTimers.values()) clearTimeout(tm);     // paused: the sweep after the reconnect re-arms them
    graceTimers = new Map();
    tokenPeer = new Map(); peerTok = new Map();
    clearTimeout(settleTimer); settleTimer = 0;
    emit("reconnecting", { attempt: attemptN, since: R.downAt, why });
    ui.render();
    scheduleRetry(session);
  }
  function scheduleRetry(my) {
    clearTimeout(retryTimer);
    const base = RETRY_DELAYS[Math.min(attemptN, RETRY_DELAYS.length - 1)];
    retryTimer = setTimeout(() => attempt(my), base ? base * (1 + Math.random() * 0.3) : 0);
  }
  async function attempt(my) {
    if (my !== session || !R || !R.down || R.dialing) return;
    if (Date.now() - R.downAt > RECONNECT_MS) return lose(t("netFail"));
    if (navigator.onLine === false) { retryTimer = setTimeout(() => attempt(my), 2000); return; }   // the "online" event retries at once
    attemptN++;
    R.dialing = true;
    try { await netOpen(R.code, R.token, my); }
    catch (e) {
      if (my === session && R && R.down) { R.dialing = false; emit("reconnecting", { attempt: attemptN, since: R.downAt }); ui.render(); scheduleRetry(my); }   // incl. "full" (our own ghost still counts): just retry
      return;
    }
    if (my !== session || !R) return;
    R.dialing = false; R.down = false;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => settle(my), SETTLE_MS);        // netOpen already said "hi" to everybody in the welcome
    ui.render();
  }
  const retryNow = () => { if (R && R.down && !R.dialing) { attemptN = Math.min(attemptN, 1); clearTimeout(retryTimer); attempt(session); } };

  // the end of a reconnect: whoever has not talked to us since the new socket opened is gone
  function settle(my) {
    settleTimer = 0;
    if (my !== session || !R || !net) return;
    R.resync = false;
    for (const p of [...R.players]) if (p.id !== R.selfId && R.players.includes(p) && !tokenPeer.has(p.id)) peerGone(p.id);
    if (!R) return;
    if (R.hostId === R.selfId) broadcastLobby();                  // the authoritative list, now swept
    if (net && R.status !== "connecting") net.send({ t: "profile", name: R.name, avatar: R.avatar, accessory: R.accessory, color: R.color });
    const info = { downMs: Date.now() - (R.downAt || Date.now()), wasHost: !!R.wasHost, isHost: R.hostId === R.selfId, status: R.status };
    R.downAt = 0; R.wasHost = false; attemptN = 0;
    emit("reconnected", info); ui.render();
  }

  async function host(opts = {}) {
    if (R) leave();
    const my = ++session;
    const name = cleanName(opts.name ?? store.get(cfg.nameKey));
    if (opts.name) store.set(cfg.nameKey, name);
    lastError = "";
    const token = makeToken();
    R = { code: makeCode(), selfId: token, token, name, hostId: null, status: "connecting", game: cfg.game, options: null, players: [], max: cfg.max, avatar: myAvatar(), accessory: myAccessory(), color: myColor() };
    ui.render();
    try { await netOpen(R.code, token, my); } catch (e) { console.error(e); if (my === session) fail(t("netFail")); throw e; }
    if (my !== session) return;
    R.hostId = R.selfId;
    R.players = [{ id: R.selfId, name, avatar: R.avatar, accessory: R.accessory, color: R.color }];
    R.status = "lobby";
    emit("status", "lobby"); emit("join", playerOf(R.selfId)); emit("players", snapshot().players);
    ui.render();
    return snapshot();
  }

  async function join(code, opts = {}) {
    code = String(code || "").trim().toUpperCase();
    if (code.length < 3) return;
    if (R) leave();
    const my = ++session;
    const name = cleanName(opts.name ?? store.get(cfg.nameKey));
    store.set(cfg.nameKey, name);
    lastError = ""; ui.lastCode = code;
    const token = makeToken();
    R = { code, selfId: token, token, name, hostId: null, status: "connecting", game: cfg.game, options: null, players: [], max: cfg.max, avatar: myAvatar(), color: myColor() };
    ui.render();
    try { await netOpen(code, token, my); } catch (e) { console.error(e); if (my === session) fail(t("netFail")); throw e; }
    if (my !== session) return;
    connectTimer = setTimeout(() => { if (my === session && R && R.status === "connecting") fail(t("noRoom")); }, 20000);
    ui.render();
    return new Promise((resolve) => {                       // resolves with the room once the host answered, null if it never does
      const offs = [on("status", (s) => { if (s === "lobby") done(snapshot()); }), on("close", () => done(null))];
      const done = (v) => { offs.forEach((o) => o()); resolve(v); };
    });
  }

  function leave() {
    if (!R) return;
    session++;
    // say goodbye, so the others drop us at once instead of keeping our seat for the grace period
    if (net && R.status !== "connecting") {
      const old = net;
      try { old.send({ t: "bye" }); } catch {}
      net = null;                                              // our own handler ignores the room from now on
      setTimeout(() => old.leave(), 400);                      // give the goodbye time to leave the channel
    }
    wipe();
    emit("close", { reason: "left" });
    ui.render();
  }

  // ---- wire protocol ----
  // { t: "hello", name }              guest -> host    "let me in"
  // { t: "lobby", players, hostId, status, game, options, max }   host -> everybody, whenever something changed
  // { t: "full" }                     host -> guest    refused
  // { t: "start", game, options, players }   host -> everybody
  // { t: "end" }                      host -> everybody  game over, back to lobby
  // { t: "g", k: type, d: data }      anybody -> anybody  game message
  const playerOf = (id) => { const p = R && R.players.find((x) => x.id === id); return p ? { id: p.id, name: p.name, avatar: p.avatar || "", accessory: p.accessory || "", color: p.color || "", host: p.id === R.hostId, you: p.id === R.selfId } : null; };
  const wireLobby = () => ({ t: "lobby", players: R.players.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar || "", accessory: p.accessory || "", color: p.color || "" })), hostId: R.hostId, status: R.status, game: R.game, options: R.options, max: R.max });
  const broadcastLobby = () => { if (net && R && !R.resync && R.hostId === R.selfId) net.send(wireLobby()); };

  // peer id (or undefined = everybody) for a seat token; unknown token → null (never fall back to a broadcast)
  const peerFor = (tok) => (tok ? tokenPeer.get(tok) || null : undefined);

  function onWire(m, peer) {
    if (!m || typeof m !== "object" || !net || !R) return;
    const from = typeof m.f === "string" ? m.f : "";
    if (!from) return;
    if (from === R.selfId) return;
    const wasAway = graceTimers.has(from) || (!!hostWait && from === R.hostId);   // a seat that dropped out is talking again
    tokenPeer.set(from, peer); peerTok.set(peer, from);     // every message teaches us where this seat talks from
    if (graceTimers.has(from)) { clearTimeout(graceTimers.get(from)); graceTimers.delete(from); }   // it is back
    if (hostWait && from === R.hostId) { clearTimeout(hostWait); hostWait = 0; ui.render(); }   // the host is back in time: no election
    const isHost = R.hostId === R.selfId;
    switch (m.t) {
      case "hi":
        // our host is back after a reload: it lost the room in memory and only knows it was the host. Hand it the room
        // as we see it ("room"), so it takes the room up again instead of opening an empty one after RESUME_WAIT.
        if (wasAway && from === R.hostId && !isHost && !R.resync && R.status !== "connecting") net.send({ ...wireLobby(), t: "room" }, peer);
        break;
      case "room":                                            // (see "hi") we are that host, back after a reload
        if (R.status !== "connecting" || !R.hostBack || String(m.hostId || "") !== R.selfId) break;
        if (!Array.isArray(m.players) || !m.players.some((p) => p && String(p.id) === from)) break;   // only a seated player may hand it over
        takeRoomBack(m);
        break;
      case "bye":                                             // left on purpose: no grace period
        if (R.players.some((p) => p.id === from)) { tokenPeer.delete(from); peerTok.delete(peer); dropPlayer(from); }
        break;
      case "hello": {
        if (!isHost || R.status === "connecting") return;
        if (R.banned && R.banned.has(from)) return net.send({ t: "kick", id: from }, peer);   // removed before: stays out
        if (!R.players.some((p) => p.id === from)) {
          // a seat that was taken during a running game may come back to it; anybody else is refused while a game runs
          const back = R.status === "playing" && !!R.seated && R.seated.has(from);
          if (!back && (R.status === "playing" || R.players.length >= R.max)) return net.send({ t: "full" }, peer);
          let name = cleanName(m.name), n = 1;
          while (R.players.some((p) => p.name === name)) name = cleanName(m.name).slice(0, 10) + ++n;
          R.players.push({ id: from, name, avatar: cleanAvatar(m.avatar), accessory: cleanAccessory(m.accessory), color: cleanColor(m.color) });
          emit("join", playerOf(from)); emit("players", snapshot().players);
        }
        broadcastLobby(); ui.render();
        break;
      }
      case "full":
        if (!isHost && from === R.hostId && !R.players.some((p) => p.id === R.selfId)) fail(t("full"));   // only the host may refuse us, and only if we have no seat
        break;
      case "kick":                                            // the host removed somebody
        if (from !== R.hostId) break;
        if (String(m.id) === R.selfId) { fail(t("kicked")); ui.show(); }
        else if (!isHost && R.players.some((p) => p.id === String(m.id))) { tokenPeer.delete(String(m.id)); dropPlayer(String(m.id)); }
        break;
      case "lobby": {
        const claims = String(m.hostId || "") === from;     // the sender says it is the host
        if (!claims) return;
        // who may speak for the room: whoever we are connecting to; otherwise the current host, the successor
        // when the old host is gone, and of two hosts (after a reload both may think so) the lower token wins
        if (R.hostId && from !== R.hostId) {
          // a host that was away (resync) always yields to whoever claims the room now
          if (isHost ? (R.resync ? false : !(from < R.selfId)) : !(!tokenPeer.has(R.hostId) || from < R.hostId)) return;
        }
        applyLobby(m, from, peer);
        break;
      }
      case "start":
        if (from === R.hostId && !isHost && R.status !== "connecting") {
          clearTimeout(connectTimer);
          onStart({ game: String(m.game || R.game || "") || null, options: m.options ?? null, players: cleanPlayers(m.players) });
        }
        break;
      case "end":
        if (from === R.hostId && !isHost) onEnd();
        break;
      case "profile": {                                       // someone changed name or avatar
        const p = R.players.find((x) => x.id === from);
        if (!p) break;
        p.name = cleanName(m.name); p.avatar = cleanAvatar(m.avatar); p.accessory = cleanAccessory(m.accessory); p.color = cleanColor(m.color);
        if (isHost) broadcastLobby();
        emit("players", snapshot().players); ui.render();
        break;
      }
      case "g":
        if (R.status === "connecting" || !R.players.some((p) => p.id === from)) return;
        emit("message", { type: String(m.k), data: m.d, from, player: playerOf(from) });
        emit("message:" + m.k, { type: String(m.k), data: m.d, from, player: playerOf(from) });
        break;
    }
  }

  function applyLobby(m, from, peer) {
    const prev = R.players, prevHost = R.hostId;
    clearTimeout(connectTimer);
    R.hostId = from;
    R.players = cleanPlayers(m.players);
    R.max = Math.min(12, m.max | 0 || R.max);
    const prevGame = R.game, prevRun = R.options && R.options.run, wasPlaying = R.status === "playing";
    R.game = m.game ? String(m.game) : null;
    R.options = m.options ?? null;
    // players who joined / left since the last list
    for (const p of R.players) if (!prev.some((x) => x.id === p.id)) emit("join", playerOf(p.id));
    for (const p of prev) if (!R.players.some((x) => x.id === p.id)) emit("leave", { id: p.id, name: p.name, host: p.id === prevHost, you: false });
    if (prevHost !== from && prevHost) emit("host", { hostId: from, previous: prevHost, you: false });
    const listed = R.players.some((p) => p.id === R.selfId);
    const running = m.status === "playing";
    // a running game is joined only with a seat in it; otherwise we wait in the lobby (and ask to be let in below)
    if (running && listed) { if (!wasPlaying || (R.options && R.options.run) !== prevRun) onStart({ game: R.game, options: R.options, players: R.players, resumed: true }); }   // also when another game started while we were away
    else if (!running && R.status !== "lobby") { R.status = "lobby"; emit("status", "lobby"); if (wasPlaying) emit("end", {}); }   // the game ended while we were away
    if (prevGame !== R.game) emit("game", R.game);
    emit("players", snapshot().players);
    // not in the list yet (joining, or back after a reload): ask the host to seat us
    if (!listed && R.hostId !== R.selfId) net.send({ t: "hello", name: R.name, avatar: R.avatar, accessory: R.accessory, color: R.color }, peer);
    ui.render();
  }

  function onPeerLeave(peer) {
    const id = peerTok.get(peer);
    peerTok.delete(peer);
    // stale leave of a connection the player already replaced (reload): nothing to do
    if (!id || tokenPeer.get(id) !== peer) return;
    tokenPeer.delete(id);
    peerGone(id);
  }

  function peerGone(id) {
    if (!R || !R.players.some((p) => p.id === id)) return;
    // a running game keeps the seat of a player who drops out for GRACE_MS: no "leave" reaches the game, so nothing
    // is forfeited, and the same player comes back to the same seat. A host that drops gets HOST_WAIT to come back
    // (short network blips are common on phones); only then does the role move on, which most games answer by voiding the round.
    if (R.status === "playing" && id !== R.selfId) {
      if (id === R.hostId && !hostWait) {
        hostWait = setTimeout(() => { hostWait = 0; if (R && R.hostId === id && !tokenPeer.has(id)) electHost(id); }, HOST_WAIT);
      }
      clearTimeout(graceTimers.get(id));
      graceTimers.set(id, setTimeout(() => { graceTimers.delete(id); if (R && !tokenPeer.has(id)) dropPlayer(id); }, GRACE_MS));
      ui.render();
      return;
    }
    dropPlayer(id);
  }

  // the player who has been in the room the longest takes over the host role; everybody computes the same answer
  function electHost(previous) {
    const alive = (p) => p.id === R.selfId || (tokenPeer.has(p.id) && !graceTimers.has(p.id));   // prefer somebody who is reachable right now
    const next = R.players.find((p) => p.id !== previous && alive(p)) || R.players.find((p) => p.id !== previous);
    R.hostId = next ? next.id : R.selfId;
    emit("host", { hostId: R.hostId, previous, you: R.hostId === R.selfId });
    if (R.hostId === R.selfId) broadcastLobby();
  }

  /** host: remove a player from the room. They are told, drop out of a running game at once and cannot come back with the same seat. */
  function kick(id) {
    if (!needHost("kick") || !net) return false;
    id = String(id);
    if (id === R.selfId || !R.players.some((p) => p.id === id)) return false;
    (R.banned || (R.banned = new Set())).add(id);
    net.send({ t: "kick", id });                              // everybody: the kicked one leaves, the others drop the seat
    clearTimeout(graceTimers.get(id)); graceTimers.delete(id);
    tokenPeer.delete(id);
    dropPlayer(id);
    return true;
  }

  function dropPlayer(id) {
    const gone = R.players.find((p) => p.id === id);
    if (!gone) return;
    const wasHost = id === R.hostId;
    if (wasHost) { clearTimeout(hostWait); hostWait = 0; }
    R.players = R.players.filter((p) => p.id !== id);
    emit("leave", { id: gone.id, name: gone.name, host: wasHost, you: false });
    if (wasHost) {
      if (R.status === "connecting") return fail(t("hostLeft"));
      electHost(id);
    } else if (R.hostId === R.selfId) broadcastLobby();
    emit("players", snapshot().players);
    ui.render();
  }

  function onStart({ game, options, players, resumed }) {
    R.status = "playing"; R.game = game; R.options = options;
    // merge avatar/accessory/color from the start payload into our player list
    const incoming = new Map((players || []).map((p) => [p.id, p]));
    for (const p of R.players) {
      const q = incoming.get(p.id);
      if (q) { p.avatar = cleanAvatar(q.avatar); p.accessory = cleanAccessory(q.accessory); p.color = cleanColor(q.color); }
    }
    R.players = R.players.filter((p) => players.some((x) => x.id === p.id));
    R.seated = new Set(players.map((p) => p.id));           // who may come back to this game after a reload
    emit("status", "playing");
    emit("start", { game, options, players: snapshot().players, isHost: R.hostId === R.selfId, resumed: !!resumed });
    if (ui.open) ui.hide();                                  // the game begins: close the lobby window (also for the clients)
    ui.render();
  }

  function onEnd() {
    R.status = "lobby"; R.options = null;
    emit("status", "lobby"); emit("end", {});
    ui.render();
  }

  // ---- host controls ----
  const canStart = () => !!R && R.players.length >= cfg.min && (cfg.gameMax == null || R.players.length <= cfg.gameMax);
  const needHost = (what) => { if (!R || R.hostId !== R.selfId) { console.warn("[Multiplayer] " + what + "() is for the host only"); return false; } return true; };

  /**
   * host: choose which game the room plays next (everybody gets a `game` event, the lobby shows it).
   * limits = { min, max } is the player count the game needs; start() and the lobby's start button respect it.
   */
  function setGame(game, limits = {}) {
    if (!needHost("setGame")) return;
    R.game = game ? String(game) : null;
    if (limits.min != null) cfg.min = limits.min | 0;
    cfg.gameMax = limits.max != null ? limits.max | 0 : null;
    broadcastLobby();
    emit("game", R.game); ui.render();
  }

  /** host: start the game for everybody in the room right now. options is any JSON the game wants everybody to get. */
  function start(options = null) {
    if (!needHost("start") || !net || R.resync || R.status !== "lobby" || !canStart()) return false;
    const players = R.players.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, accessory: p.accessory, color: p.color }));
    net.send({ t: "start", game: R.game, options, players });
    onStart({ game: R.game, options, players });
    return true;
  }

  /** host: the game is over – everybody is back in the lobby, the room stays. */
  function endGame() {
    if (!needHost("endGame") || !net || R.status !== "playing") return;
    net.send({ t: "end" });
    onEnd();
  }

  /** send a game message to everybody else (or only to the player with id `to`) */
  function send(type, data, to) {
    if (!net || !R || R.status === "connecting") return false;
    const peer = peerFor(to);
    if (peer === null) return false;                        // that player is not reachable right now: drop, never broadcast a private message
    net.send({ t: "g", k: String(type), d: data }, peer);
    return true;
  }

  /** hand a message to our own listeners as if it had come from `from` (used to replay a remembered game state after a reload) */
  function deliver(type, data, from) {
    const ev = { type: String(type), data, from, player: playerOf(from) };
    emit("message", ev); emit("message:" + ev.type, ev);
  }

  // ---- reload: pick the room up again ----
  // The saved seat token is used again. If the room still runs, the host (or a successor) seats us; if nobody
  // answers within RESUME_WAIT, the room is alone or gone, so we open it again under the same code as host.
  function resume(saved) {
    if (R) return;
    const my = ++session;
    lastError = "";
    R = { code: saved.code, selfId: saved.token, token: saved.token, name: saved.name, hostId: null, status: "connecting", game: cfg.game, options: null, players: [], max: cfg.max, avatar: myAvatar(), accessory: myAccessory(), color: myColor(), hostBack: !!saved.host };
    ui.render();
    netOpen(saved.code, saved.token, my).then(() => {
      if (my !== session || !R) return;
      connectTimer = setTimeout(() => { if (my === session && R && R.status === "connecting") becomeHost(); }, RESUME_WAIT);
    }, (e) => { if (e && e.message !== "stale") console.error(e); if (my === session) lose(t("netFail")); });   // keep the seat: "Neu verbinden" tries again
  }

  // a host back after a reload: take the room up again with the players and the running game the others kept
  function takeRoomBack(m) {
    clearTimeout(connectTimer);
    R.hostBack = false;
    R.hostId = R.selfId;
    R.players = cleanPlayers(m.players);
    if (!R.players.some((p) => p.id === R.selfId)) R.players.unshift({ id: R.selfId, name: R.name, avatar: R.avatar, accessory: R.accessory, color: R.color });
    R.max = Math.min(12, m.max | 0 || R.max);
    R.game = m.game ? String(m.game) : null;
    R.options = m.options ?? null;
    emit("join", playerOf(R.selfId));
    if (m.status === "playing") onStart({ game: R.game, options: R.options, players: R.players, resumed: true });
    else { R.status = "lobby"; emit("status", "lobby"); }
    emit("game", R.game); emit("players", snapshot().players);
    broadcastLobby();
    ui.render();
  }

  function becomeHost() {
    clearTimeout(connectTimer);
    R.hostId = R.selfId;
    R.players = [{ id: R.selfId, name: R.name, avatar: R.avatar, accessory: R.accessory, color: R.color }];
    R.status = "lobby";
    emit("status", "lobby"); emit("join", playerOf(R.selfId)); emit("players", snapshot().players);
    ui.render();
  }

  function restoreSession() {
    const saved = keep.get();
    if (!saved || R) return;
    const u = urlRoom();
    if (u && u !== saved.code) { keep.clear(); return; }   // an invite link for another room wins
    resume(saved);
  }

  // ---- profile: name and avatar, kept for the next room and shared with the room at once ----
  function updateProfile({ name, avatar, accessory, color } = {}) {
    if (name != null) store.set(cfg.nameKey, cleanName(name));
    if (avatar != null) store.set(AVATAR_KEY, cleanAvatar(avatar));
    if (accessory !== undefined) store.set(ACCESSORY_KEY, cleanAccessory(accessory));
    if (color != null) store.set(COLOR_KEY, cleanColor(color));
    if (!R) return ui.render();
    if (name != null) R.name = cleanName(name);
    if (avatar != null) R.avatar = cleanAvatar(avatar);
    if (accessory !== undefined) R.accessory = cleanAccessory(accessory);
    if (color != null) R.color = cleanColor(color);
    const me = R.players.find((p) => p.id === R.selfId);
    if (me) { me.name = R.name; me.avatar = R.avatar; me.accessory = R.accessory; me.color = R.color; }
    if (net && R.status !== "connecting") net.send({ t: "profile", name: R.name, avatar: R.avatar, accessory: R.accessory, color: R.color });
    if (R.hostId === R.selfId) broadcastLobby();
    emit("players", snapshot().players);
    ui.render();
  }

  // ---- invitation link + QR code ----
  const roomUrl = (code) => {
    // the game is part of the path (/games/<id>/), so only the room goes into the query
    const u = new URL(location.href);
    u.hash = ""; u.search = "";
    u.searchParams.set("room", code || (R && R.code) || "");
    return u.toString();
  };
  const urlRoom = () => (new URLSearchParams(location.search).get("room") || "").trim().toUpperCase().slice(0, CODE_LEN);

  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  }
  let qrLoading = null;
  const ensureQR = () => window.qrcode ? Promise.resolve() : qrLoading || (qrLoading = loadScript(QR_LIB).catch((e) => { qrLoading = null; console.error(e); }));

  function qrSvg(text) {
    const q = window.qrcode(0, "M");
    q.addData(text); q.make();
    const n = q.getModuleCount(), m = 2;
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) d += `M${c + m} ${r + m}h1v1h-1z`;
    return `<svg viewBox="0 0 ${n + m * 2} ${n + m * 2}" shape-rendering="crispEdges" role="img" aria-label="QR"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
  }

  // ---- lobby window ----
  // Two states: a form (name, create room, join with code) and the lobby (code, link, players, start).
  // Ids and classes are all prefixed mp- and styled in multiplayer.css from the theme variables.
  const ui = {
    el: null, qrEl: null, profEl: null, open: false, copied: false, qrOpen: false, profOpen: false, lastCode: "", buttons: new Set(),

    ensure() {
      if (this.el) return;
      this.el = document.createElement("div");
      this.el.id = "mp-ui";
      this.el.innerHTML = `<div class="mp-box" role="dialog" aria-modal="true"></div>`;
      this.qrEl = document.createElement("aside");
      this.qrEl.id = "mp-qr";
      // the profile panel on the left (like the QR board on the right)
      this.profEl = document.createElement("aside");
      this.profEl.id = "mp-prof";
      document.body.append(this.el, this.qrEl, this.profEl);
      this.el.addEventListener("click", (e) => this.click(e));
      this.profEl.addEventListener("click", (e) => this.click(e));
      // profile saves itself when the name field is left (or Enter is pressed)
      const onChange = (e) => {
        if (e.target.id === "mp-pname") updateProfile({ name: e.target.value });
        else if (e.target.id === "mp-name") store.set(cfg.nameKey, cleanName(e.target.value));
      };
      this.el.addEventListener("change", onChange);
      this.profEl.addEventListener("change", onChange);
      this.qrEl.addEventListener("click", (e) => { if (e.target.closest("[data-act=qrclose]")) { this.qrOpen = false; this.render(); } });
      this.el.addEventListener("keydown", (e) => {
        if (e.key === "Escape") this.hide();
        else if (e.key === "Enter" && e.target.id === "mp-code") this.click({ target: this.el.querySelector('[data-act="join"]') });
      });
    },

    show(prefill) { this.ensure(); this.open = true; this.el.classList.add("show"); this.render(prefill); },
    hide() { this.open = false; this.linkJoin = false; if (this.el) this.el.classList.remove("show"); this.renderQR(); },

    render(prefill) {
      if (R) {
        this.linkJoin = false;
        const prev = keep.get();                 // while connecting the host role is unknown: keep what we knew before the reload
        const host = R.status === "connecting" ? !!(prev && prev.token === R.token && prev.host) : R.hostId === R.selfId;
        keep.set({ code: R.code, name: R.name, token: R.token, host, at: Date.now() });
      }
      dock.render();
      for (const b of this.buttons) { b.classList.toggle("mp-live", !!R && R.status !== "connecting"); b.classList.toggle("mp-down", !!R && !!(R.down || R.resync)); b.textContent = R ? t("lobbyBtn") : t("button"); }   // in a room the button says Lobby
      if (!this.el || !this.open) return;
      const box = this.el.querySelector(".mp-box");
      const keepCode = prefill || (this.el.querySelector("#mp-code") || {}).value || (lastError ? this.lastCode : "") || "";
      const keepName = (this.el.querySelector("#mp-name") || {}).value;
      const S = R && snapshot();
      const initial = (n) => esc([...String(n).trim()][0] || "?").toUpperCase();
      const avRow = (cur) => `<div class="mp-lbl">${t("avatar")}</div><div class="mp-avs mp-av-grid">${AVATAR_FILES.map((a) => `<button type="button" class="mp-av-pick${a === cur ? " on" : ""}" data-act="avatar" data-v="${a}" aria-label="${a}"><img src="/avatar/${esc(a)}" style="width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain;" alt="" /></button>`).join("")}</div>`;
      const colRow = (cur) => `<div class="mp-lbl">${t("color")}</div><div class="mp-avs">${COLORS.map((c) => `<button type="button" class="mp-col-pick${c === cur ? " on" : ""}" data-act="color" data-v="${c}" aria-label="${c}" style="background:${c}"></button>`).join("")}</div>`;
      const head = `<button class="mp-x" data-act="close" aria-label="${t("close")}">✕</button><div class="mp-head"><h3>${t("title")}</h3>`;
      const codeBlock = (c) => `<div class="mp-lbl">${t("roomCode")}</div><div class="mp-code">${esc(c)}</div>`;
      const leaveBtn = `<button class="mp-sec" data-act="leave">${t("leave")}</button>`;
      const copyIco = `<svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15"/></svg>`;
      const shareIco = `<svg viewBox="0 0 24 24"><path d="M12 15V3M8 7l4-4 4 4"/><path d="M6 11H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1"/></svg>`;
      const shareBtn = navigator.share ? `<button class="mp-sec mp-wide mp-copy" data-act="share">${shareIco}${t("share")}</button>` : "";   // native share sheet (AirDrop, Messages, …) where the browser has one
      const linkBtn = shareBtn + `<button class="mp-sec mp-wide mp-copy" data-act="copy">${copyIco}${this.copied ? t("copied") : t("copyLink")}</button>`;
      let h;
      const saved = !R ? keep.get() : null;
      const down = !!R && !!(R.down || R.resync);
      const linkMsg = down ? `<p class="mp-link${R.down ? "" : " mp-link-sync"}" role="status"><span class="mp-spin" aria-hidden="true"></span>${R.down ? t("reconnecting") : t("syncing")}</p>` : "";
      if (!R) {
        h = `${head}<p class="mp-sub">${t("sub", { max: cfg.max })}</p></div>
          ${saved ? `<div class="mp-section mp-lostbox"><b>${t("lostT")}</b><small>${t("lostS", { code: esc(saved.code) })}</small><button class="mp-primary mp-wide" data-act="resume">${t("reconnect")}</button></div>` : ""}
          <div class="mp-field"><label for="mp-name">${t("yourName")}</label><input id="mp-name" maxlength="12" autocomplete="off" spellcheck="false" value="${esc(keepName ?? store.get(cfg.nameKey))}" placeholder="${esc(t("player"))}"></div>
          ${this.linkJoin && !lastError ? "" : `<div class="mp-section"><b>${t("hostT")}</b><small>${t("hostS")}</small><button class="mp-primary mp-wide" data-act="host">${t("create")}</button></div>
          <div class="mp-or"><span>${t("or")}</span></div>`}
          <div class="mp-section"><b>${t("joinT")}</b><div class="mp-row"><input id="mp-code" maxlength="${CODE_LEN}" autocomplete="off" spellcheck="false" placeholder="ABCDE" aria-label="${t("roomCode")}" value="${esc(keepCode)}"><button class="mp-primary" data-act="join">${t("join")}</button></div></div>
          ${lastError ? `<p class="mp-err">${esc(lastError)}</p>` : ""}`;
      } else if (R.status === "connecting") {
        h = `${head}</div>${codeBlock(R.code)}<p class="mp-sub">${t("connecting")}</p><div class="mp-act">${leaveBtn}</div>`;
      } else {
        const isHost = S.isHost, playing = R.status === "playing", enough = canStart(), tooMany = cfg.gameMax != null && R.players.length > cfg.gameMax;
        const keepPname = (this.el.querySelector("#mp-pname") || {}).value;
        const list = S.players.map((p) => `<li class="${p.you ? "me" : ""}${p.away ? " away" : ""}">${compHtml(p.avatar || "", "", 30, p.color || "")}${p.host ? CROWN : ""}<span class="mp-nm">${esc(p.name)}${p.you ? `<em>${t("you")}</em>` : ""}${p.host ? `<em>${t("host")}</em>` : ""}</span>${isHost && !p.you ? `<button type="button" class="mp-kick" data-act="kick" data-id="${esc(p.id)}" title="${t("kick")}" aria-label="${t("kick")}: ${esc(p.name)}">✕</button>` : ""}</li>`).join("");
        let act;
        const dis = down ? " disabled" : "";
        if (playing) act = `<p class="mp-hint">${t("inGame")}</p>${isHost ? `<button class="mp-primary mp-wide" data-act="end"${dis}>${t("back")}</button>` : ""}`;
        else if (isHost && !cfg.lobbyStart) act = `<button class="mp-primary mp-wide" data-act="pick"${dis}>${t("pick")}</button>`;
        else if (isHost) act = `<button class="mp-primary mp-wide" data-act="start" ${enough && !down ? "" : "disabled"}>${t("start")}</button>${enough ? "" : `<p class="mp-hint">${tooMany ? t("tooMany", { n: cfg.gameMax }) : t("needMore")}</p>`}`;
        else act = `<p class="mp-hint">${t("waitHost")}</p>`;
        h = `${head}</div><div class="mp-coderow">${codeBlock(R.code)}<button class="mp-qr-toggle" data-act="qr" aria-label="${t("qrShow")}" title="${t("qrShow")}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v0M17 17v4h4"/></svg></button></div>${linkBtn}
          ${R.game ? `<div class="mp-game"><span>${t("game")}</span><b>${esc(gameTitle(R.game))}</b></div>` : ""}
          <div class="mp-me"><button type="button" class="mp-me-big" data-act="prof" aria-label="${t("profileT")}" style="${R.color ? "background:" + R.color : ""}">${compHtml(R.avatar || "", "", 96, R.color || "")}</button><small>${t("profileT")}</small></div>
          <div class="mp-plh"><span>${t("players")}</span><b>${S.players.length}/${R.max}</b></div><ul class="mp-pl">${list}</ul>
          
          ${linkMsg}
          <div class="mp-act">${act}${leaveBtn}</div>`;
      }
      box.innerHTML = h;
      this.renderQR();
    },

    // the profile panel on the left: name, avatar and colour (shown from the big icon in the lobby window)
    renderProf() {
      if (!this.profEl) return;
      const show = this.open && !!R && R.status !== "connecting";      // always on the desktop; on phones it is behind the toggle (CSS)
      this.profEl.classList.toggle("show", show);
      this.profEl.classList.toggle("mp-prof-open", this.profOpen);
      if (!show) return;
      const keep = (this.profEl.querySelector("#mp-pname") || {}).value;
      this.profEl.innerHTML = `<button class="mp-qr-close" data-act="profclose" aria-label="${t("close")}">✕</button><h4>${t("profileT")}</h4>
        <div class="mp-field"><label for="mp-pname">${t("yourName")}</label><input id="mp-pname" maxlength="12" autocomplete="off" spellcheck="false" value="${esc(keep ?? R.name)}" placeholder="${esc(t("player"))}"></div>
        <div class="mp-section"><div class="mp-lbl">${t("avatar")}</div><div class="mp-avs mp-av-grid">${AVATAR_FILES.map((a) => `<button type="button" class="mp-av-pick${a === R.avatar ? " on" : ""}" data-act="avatar" data-v="${a}" aria-label="${a}"><img src="/avatar/${esc(a)}" style="width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain;" alt="" /></button>`).join("")}</div></div>
        <div class="mp-section"><div class="mp-lbl">${t("color")}</div><div class="mp-avs">${COLORS.map((c) => `<button type="button" class="mp-col-pick${c === R.color ? " on" : ""}" data-act="color" data-v="${c}" aria-label="${c}" style="background:${c}"></button>`).join("")}</div></div>`;
    },

    pickers(av, col) {
      return `<div class="mp-lbl">${t("avatar")}</div><div class="mp-avs mp-av-grid">${AVATAR_FILES.map((a) => `<button type="button" class="mp-av-pick${a === av ? " on" : ""}" data-act="avatar" data-v="${a}" aria-label="${a}"><img src="/avatar/${esc(a)}" style="width:100%;height:100%;max-width:100%;max-height:100%;object-fit:contain;" alt="" /></button>`).join("")}</div><div class="mp-lbl">${t("color")}</div><div class="mp-avs">${COLORS.map((c) => `<button type="button" class="mp-col-pick${c === col ? " on" : ""}" data-act="color" data-v="${c}" aria-label="${c}" style="background:${c}"></button>`).join("")}</div>`;
    },

    // the invitation board on the right edge of the screen; never shifts the lobby window
    renderQR() {
      this.renderProf();
      if (!this.qrEl) return;
      const show = this.open && !!R && R.status === "lobby";
      this.qrEl.classList.toggle("show", show);
      this.el.classList.toggle("mp-with-qr", show);
      this.qrEl.classList.toggle("mp-qr-open", this.qrOpen);      // phones: the board shows only when opened
      this.el.classList.toggle("mp-qr-open", this.qrOpen);
      if (!show) return;
      const code = R.code, url = roomUrl(code);
      if (this.qrEl.dataset.url === url && this.qrEl.querySelector(".mp-qrimg")) return;
      if (!window.qrcode) { ensureQR().then(() => { if (R && R.code === code) this.renderQR(); }); return; }
      this.qrEl.dataset.url = url;
      this.qrEl.innerHTML = `<button class="mp-qr-close" data-act="qrclose" aria-label="${t("close")}">✕</button><h4>${t("qrTitle")}</h4><div class="mp-qrimg">${qrSvg(url)}</div><div class="mp-qc">${esc(code)}</div><p>${t("qrHint")}</p>`;
    },

    click(e) {
      if (e.target === this.el) return this.hide();
      const b = e.target.closest && e.target.closest("[data-act]");
      if (!b) return;
      const val = (id) => ((this.profEl && this.profEl.querySelector(id)) || this.el.querySelector(id) || {}).value;
      switch (b.dataset.act) {
        case "close": this.hide(); break;
        case "qr": this.qrOpen = !this.qrOpen; this.render(); break;   // phones: the QR board sits behind this button
        case "host": host({ name: val("#mp-name") }).catch(() => {}); break;
        case "join": join(val("#mp-code"), { name: val("#mp-name") }).catch(() => {}); break;
        case "start": start(cfg.startOptions ? cfg.startOptions() : null); break;
        case "end": endGame(); break;
        case "pick": this.hide(); emit("pick", {}); break;       // host wants to choose the game: back to the page that shows the picker
        case "leave": leave(); break;
        case "resume": reconnect(); break;
        case "kick": kick(b.dataset.id); break;
        case "prof": this.profOpen = !this.profOpen; this.renderProf(); break;   // the big own icon opens the profile panel
        case "profclose": this.profOpen = false; this.renderProf(); break;
        case "avatar": updateProfile({ avatar: b.dataset.v, name: val("#mp-pname") ?? val("#mp-name") }); break;
        case "color": updateProfile({ color: b.dataset.v, name: val("#mp-pname") ?? val("#mp-name") }); break;
        case "share":
          navigator.share({ title: t("title"), text: t("shareText", { code: R.code }), url: roomUrl() }).catch(() => {});   // user cancelling the sheet rejects: ignore
          break;
        case "copy": {
          (navigator.clipboard ? navigator.clipboard.writeText(roomUrl()) : Promise.reject()).catch(() => {});
          this.copied = true; this.render(); setTimeout(() => { this.copied = false; this.render(); }, 1800);
          break;
        }
      }
    },
  };

  const gameTitle = (id) => {
    try { const g = (window.MP_GAMES || (typeof GAMES !== "undefined" ? GAMES : [])).find((x) => x.id === id); return g ? g.title : id; } catch { return id; }
  };

  // the dock in the top left corner: the lobby button and, once you are in a room, the players below it
  // (avatar + name). While the room is in the lobby state, the host crown sits on the button itself.
  const CROWN = `<svg class="mp-crown" viewBox="0 0 24 24" aria-label="${"Host"}"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z" fill="currentColor"/></svg>`;
  const hue = (id) => { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const dock = {
    el: null, list: null, link: null,
    mount() {
      if (this.el) return this.el;
      this.el = document.createElement("div");
      this.el.id = "mp-dock";
      this.el.innerHTML = `<div class="mp-dock-btn"></div><div class="mp-dock-link" role="status" hidden></div><ul class="mp-dock-list" aria-label="${t("players")}"></ul>`;
      document.body.appendChild(this.el);
      this.list = this.el.querySelector("ul");
      this.link = this.el.querySelector(".mp-dock-link");
      this.link.addEventListener("click", (e) => { if (e.target.closest("[data-act=resume]")) reconnect(); });
      mountButton(this.el.querySelector(".mp-dock-btn"), { className: "primary" });
      this.render();
      return this.el;
    },
    render() {
      if (!this.el) return;
      const S = R && R.status !== "connecting" ? snapshot() : null;
      // connection state: reconnecting (automatic) / synchronising / gave up (session kept, button to retry)
      const saved = !R ? keep.get() : null;
      const msg = R && R.down ? `<span class="mp-spin" aria-hidden="true"></span>${t("reconnecting")}` : R && R.resync ? `<span class="mp-spin" aria-hidden="true"></span>${t("syncing")}` : saved ? `${t("lostT")} <button type="button" data-act="resume">${t("reconnect")}</button>` : "";
      if (this.link) { this.link.hidden = !msg; this.link.classList.toggle("mp-lost", !!saved); this.link.innerHTML = msg; }
      this.list.innerHTML = S ? S.players.map((p) => `<li class="${p.you ? "me" : ""}${p.host ? " host" : ""}${p.away ? " away" : ""}">${compHtml(p.avatar || "", "", 28, p.color || "")}${p.host ? CROWN : ""}<span class="mp-dock-nm">${esc(p.name)}${p.you ? `<em>${t("you")}</em>` : ""}</span></li>`).join("") : "";
    },
  };

  /** drop a "Mehrspieler" button into any element; opens the lobby window on click */
  function mountButton(parent, opts = {}) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "mp-launch" + (opts.className ? " " + opts.className : "");
    b.textContent = opts.label || t("button");
    b.addEventListener("click", () => ui.show());
    (parent || document.body).appendChild(b);
    ui.buttons.add(b); ui.render();
    return b;
  }

  /** change the defaults before the room is opened (all optional) */
  function configure(o = {}) {
    Object.assign(cfg, o);
    if (R && o.max) R.max = Math.min(12, o.max | 0);
  }

  /**
   * Call from a game: open the lobby window if the page was opened through an invite link
   * (…?room=CODE) so the code is already in the "join" field. Returns true when it did.
   */
  function openFromUrl() {
    const c = urlRoom();
    if (!c || R) return false;
    ui.linkJoin = true;                      // an invitation: just offer joining, not "open a new room"
    ui.show(c);
    return true;
  }

  window.Multiplayer = {
    mountDock: () => dock.mount(),
    avatarHtml: (av, acc, size, color) => compHtml(av || "", acc || "", size || 48, color || ""),
    configure, host, join, leave, kick, reconnect, resume: reconnect, send, deliver, on, setGame, start, endGame, roomUrl, mountButton, openFromUrl,
    onMessage: (type, fn) => on("message:" + type, fn),
    openUI: (prefill) => ui.show(prefill),
    closeUI: () => ui.hide(),
    get state() { return snapshot(); },
    get players() { return R ? snapshot().players : []; },
    get me() { return R && playerOf(R.selfId); },
    get isHost() { return !!R && R.hostId === R.selfId; },
    get connected() { return !!R && R.status !== "connecting" && !R.down; },
    get reconnecting() { return !!R && !!(R.down || R.resync); },
    get hasSession() { return !R && !!keep.get(); },
    _debugDrop: () => { if (net) { net.dropTest(); return true; } return false; },          // testing: close the socket (code 4000) as if the network broke
    _debugSilent: (ms = 15000) => { if (net) { net.silence(ms); return true; } return false; },   // testing: ignore incoming frames for ms (half-open socket)
    get error() { return lastError; },
  };

  /** retry now: while reconnecting skip the backoff; after giving up ("Neu verbinden") resume the kept seat */
  function reconnect() {
    if (R) { if (R.down) retryNow(); else if (net) net.probe(); return; }
    const s = keep.get();
    if (s) resume(s);
  }
  // wake-up triggers: mobile browsers freeze timers and kill sockets in the background, laptops sleep with half-open sockets
  window.addEventListener("online", () => { retryNow(); if (net) net.probe(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { retryNow(); if (net) net.probe(); } });

  // a reload in the same tab: pick the room up again (after the scripts of the page have run)
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => setTimeout(restoreSession, 0));
  else setTimeout(restoreSession, 0);
})();
