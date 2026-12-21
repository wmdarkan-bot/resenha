// Resenha — servidor de salas: chat, presença, porteiro e sinalização WebRTC (voz e tela).
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const express = require("express");
const { Server } = require("socket.io");

const PORT = process.env.PORT || 3000;
const MAX_HISTORY = 150;      // mensagens guardadas por sala (só na memória)
const MAX_USERS = 12;         // limite por sala (conexão P2P em malha)
const MAX_MSG_LEN = 2000;
const MAX_PENDING = 10;       // pessoas esperando na porta
const MAX_CHANNELS = 20;      // canais de voz por sala
const DEFAULT_CHANNELS = [
  ["geral", "Geral"], ["cs2", "Counter-Strike 2"], ["lol", "League of Legends"],
].map(([id, name]) => ({ id, name }));
const SOUND_IDS = new Set(["buzina", "tambor", "vitoria", "triste", "suspense", "moeda", "errou", "palmas"]);

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4e6 });

// Só quem tem a chave de administrador (variável ADMIN_KEY no Render) cria salas.
const ADMIN_KEY = process.env.ADMIN_KEY || "";
if (!ADMIN_KEY) console.warn("ADMIN_KEY não configurada: qualquer pessoa pode criar salas.");
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const keyFailures = new Map(); // ip -> { n, t }
function checkAdmin(key, ip) {
  if (!ADMIN_KEY || !key) return false;
  const f = keyFailures.get(ip);
  const recent = f && Date.now() - f.t < 15 * 60e3;
  if (recent && f.n >= 10) return "blocked";
  if (crypto.timingSafeEqual(sha(key), sha(ADMIN_KEY))) { keyFailures.delete(ip); return true; }
  keyFailures.set(ip, { n: (recent ? f.n : 0) + 1, t: Date.now() });
  return "wrong";
}

// Imagens do chat: ficam só na memória e somem quando a sala fecha.
const IMAGE_TYPES = {
  "image/jpeg": [0xff, 0xd8], "image/png": [0x89, 0x50, 0x4e, 0x47],
  "image/gif": [0x47, 0x49, 0x46], "image/webp": [0x52, 0x49, 0x46, 0x46],
};
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 150 * 1024 * 1024;
const images = new Map(); // id -> { buf, type }
let imageBytes = 0;
function dropImage(id) {
  const im = images.get(id);
  if (im) { imageBytes -= im.buf.length; images.delete(id); }
}
app.get("/healthz", (req, res) => res.type("text/plain").send("ok"));
app.get("/img/:id", (req, res) => {
  const im = images.get(req.params.id);
  if (!im) return res.status(404).type("text/plain").send("Imagem não encontrada (a sala foi fechada).");
  res.set({
    "Content-Type": im.type, "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'",
  });
  res.send(im.buf);
});

for (const f of ["index.html", "style.css", "app.js"]) {
  app.get(f === "index.html" ? "/" : "/" + f, (req, res) => res.sendFile(path.join(__dirname, f)));
}

// Servidores STUN/TURN entregues ao navegador.
// Para amigos com rede restrita, configure TURN_URL, TURN_USER e TURN_PASS.
app.get("/config", (req, res) => {
  const iceServers = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(",").map((s) => s.trim()),
      username: process.env.TURN_USER || "",
      credential: process.env.TURN_PASS || "",
    });
  }
  res.json({ iceServers });
});

// rooms: nome -> { users, history, hostId, pending: Map<socketId, nome>, tokens: Map<token, nome> }
const rooms = new Map();

const cleanRoom = (s) =>
  String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const cleanName = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 24);
const COLORS = ["#ff6b6b", "#feca57", "#48dbfb", "#1dd1a1", "#ff9ff3", "#54a0ff", "#ff9f43", "#5f27cd", "#00d2d3", "#c8d6e5"];

function publicUser(u, room) {
  return {
    id: u.id, name: u.name, color: u.color, isHost: room.hostId === u.id, channel: u.channel, status: u.status || null,
    mod: !!(u.token && room.mods?.has(u.token)),
    inVoice: u.inVoice, muted: u.muted, deafened: u.deafened,
    sharing: u.sharing, micStreamId: u.micStreamId, screenStreamId: u.screenStreamId,
  };
}
function userList(room) { return [...room.users.values()].map((u) => publicUser(u, room)); }
function broadcastUsers(roomName) {
  const room = rooms.get(roomName);
  if (room) io.to(roomName).emit("users", userList(room));
}
function pushMessage(roomName, msg) {
  const room = rooms.get(roomName);
  if (!room) return;
  room.history.push(msg);
  if (room.history.length > MAX_HISTORY) room.owners?.delete(room.history.shift().id);
  io.to(roomName).emit("message", msg);
}
let seq = 0;
const newId = () => Date.now().toString(36) + (seq++).toString(36);
const sys = (roomName, text) => pushMessage(roomName, { id: newId(), system: true, text, ts: Date.now() });

// Mostra ao dono todos que estão esperando na porta.
function sendKnocks(roomName) {
  const room = rooms.get(roomName);
  if (!room) return;
  const list = [...room.pending].map(([id, name]) => ({ id, name }));
  // Dono, administrador e moderadores veem quem está na porta.
  for (const u of room.users.values()) {
    const s = io.sockets.sockets.get(u.id);
    if (u.id === room.hostId || room.mods?.has(u.token) || s?.data.isAdmin) io.to(u.id).emit("knocks", list);
  }
}

// Coloca um socket para dentro da sala e devolve os dados iniciais.
function admit(socket, roomName, name, token, makeHost) {
  const room = rooms.get(roomName);
  const used = new Set([...room.users.values()].map((u) => u.color));
  const color = COLORS.find((c) => !used.has(c)) || COLORS[room.users.size % COLORS.length];
  const user = {
    id: socket.id, name, color,
    channel: null, inVoice: false, muted: false, deafened: false, sharing: false,
    micStreamId: null, screenStreamId: null,
  };
  if (!room.hostId || makeHost) room.hostId = socket.id;
  if (!token || !room.tokens.has(token)) token = crypto.randomBytes(16).toString("hex");
  room.tokens.set(token, name);
  user.token = token;
  socket.data.room = roomName;
  socket.data.token = token;
  room.users.set(socket.id, user);
  socket.join(roomName);
  socket.to(roomName).emit("peer-joined", publicUser(user, room));
  broadcastUsers(roomName);
  sys(roomName, `${name} entrou na sala`);
  if (room.hostId === socket.id) sendKnocks(roomName);
  return {
    ok: true, room: roomName, token, me: publicUser(user, room),
    users: userList(room), history: room.history, channels: room.channels,
    mine: room.history.filter((m) => room.owners?.get(m.id) === token).map((m) => m.id),
  };
}

io.on("connection", (socket) => {
  const currentRoom = () => (socket.data.room ? rooms.get(socket.data.room) : null);
  const isHost = () => currentRoom()?.hostId === socket.id;
  // Pode mover, remover e aceitar pessoas: dono, administrador ou moderador.
  const canMod = () => {
    const room = currentRoom();
    return !!room && (room.hostId === socket.id || !!socket.data.isAdmin || !!room.mods?.has(socket.data.token));
  };

  socket.on("join", ({ room, name, token, adminKey } = {}, ack) => {
    if (typeof ack !== "function" || socket.data.room || socket.data.waiting) return;
    const r = cleanRoom(room);
    const n = cleanName(name);
    if (!r || !n) return ack({ error: "Informe seu apelido e o nome da sala." });
    const ip = String(socket.handshake.headers["x-forwarded-for"] || socket.handshake.address).split(",")[0].trim();
    const admin = checkAdmin(adminKey, ip);
    if (admin === "blocked") return ack({ error: "Muitas tentativas com a chave errada. Espere 15 minutos.", badKey: true });
    if (admin === "wrong") return ack({ error: "Chave de administrador incorreta.", badKey: true });

    let roomObj = rooms.get(r);
    if (!roomObj) {
      if (ADMIN_KEY && admin !== true) {
        return ack({ error: "Essa sala ainda não está aberta. Só o administrador pode criar salas: tente de novo quando ele estiver online." });
      }
      // Sala nova: quem cria vira o dono.
      roomObj = {
        users: new Map(), history: [], hostId: null, pending: new Map(), tokens: new Map(), images: [], owners: new Map(), mods: new Set(),
        channels: DEFAULT_CHANNELS.map((c) => ({ ...c })),
        persistent: !!ADMIN_KEY, // sala do administrador fica aberta até ele fechar
      };
      rooms.set(r, roomObj);
      socket.data.isAdmin = admin === true;
      return ack({ ...admit(socket, r, n, null), admin: admin === true });
    }
    if (roomObj.users.size >= MAX_USERS) return ack({ error: `A sala está cheia (máx. ${MAX_USERS}).` });

    // O administrador entra direto e assume a coroa.
    if (admin === true) {
      socket.data.isAdmin = true;
      const out = admit(socket, r, n, token ? String(token) : null, true);
      sys(r, `${n} (administrador) assumiu a sala`);
      return ack({ ...out, admin: true });
    }

    // Sala aberta mas vazia: só entra quem já foi aceito antes.
    if (!roomObj.users.size && !(token && roomObj.tokens.has(String(token)))) {
      return ack({ error: "Ninguém está na sala agora. Tente de novo quando o dono estiver online." });
    }

    // Já foi aceito antes (reconexão ou recarregou a página): entra direto.
    if (token && roomObj.tokens.has(String(token))) return ack(admit(socket, r, n, String(token)));

    // Senão, espera o dono permitir.
    if (roomObj.pending.size >= MAX_PENDING) return ack({ error: "Tem gente demais esperando. Tente de novo daqui a pouco." });
    socket.data.waiting = r;
    socket.data.waitName = n;
    roomObj.pending.set(socket.id, n);
    sendKnocks(r);
    ack({ waiting: true, room: r });
  });

  socket.on("cancel-wait", () => {
    const r = socket.data.waiting;
    if (!r) return;
    rooms.get(r)?.pending.delete(socket.id);
    socket.data.waiting = null;
    sendKnocks(r);
  });

  // Dono responde a quem bateu na porta.
  socket.on("answer", ({ id, allow } = {}) => {
    if (!canMod()) return;
    const r = socket.data.room;
    const room = rooms.get(r);
    if (!room.pending.has(id)) return;
    const name = room.pending.get(id);
    room.pending.delete(id);
    sendKnocks(r);
    const target = io.sockets.sockets.get(id);
    if (!target) return;
    target.data.waiting = null;
    if (!allow) { target.emit("denied", "O dono da sala não liberou sua entrada."); return; }
    if (room.users.size >= MAX_USERS) { target.emit("denied", `A sala está cheia (máx. ${MAX_USERS}).`); return; }
    target.emit("admitted", admit(target, r, name, null));
  });

  // Dono ou administrador dá (ou tira) a permissão de moderador.
  socket.on("set-mod", ({ id, on } = {}) => {
    if (!isHost() && !socket.data.isAdmin) return;
    const room = currentRoom();
    const u = room?.users.get(id);
    if (!u || !u.token || id === room.hostId) return;
    if (on) room.mods.add(u.token); else room.mods.delete(u.token);
    broadcastUsers(socket.data.room);
    sys(socket.data.room, on ? `${u.name} agora é moderador(a)` : `${u.name} deixou de ser moderador(a)`);
    if (on) sendKnocks(socket.data.room); else io.to(id).emit("knocks", []);
  });

  // Dono, administrador ou moderador arrasta alguém para outro canal.
  socket.on("move", ({ id, channel } = {}) => {
    if (!canMod()) return;
    const room = currentRoom();
    const u = room?.users.get(id);
    const ch = room?.channels.find((c) => c.id === channel);
    if (!u || !ch || u.channel === ch.id) return; // quem está só no chat recebe um convite
    io.to(id).emit("moved", { channel: ch.id, by: room.users.get(socket.id)?.name || "O dono" });
  });

  // Dono remove alguém da sala (e cancela o acesso salvo dessa pessoa).
  socket.on("kick", (id) => {
    if (!canMod() || id === socket.id) return;
    const target = io.sockets.sockets.get(id);
    if (!target || target.data.room !== socket.data.room) return;
    const room = currentRoom();
    // Ninguém remove o dono nem o administrador; moderador não remove outro moderador.
    const boss = isHost() || !!socket.data.isAdmin;
    if (room.hostId === id || target.data.isAdmin || (!boss && room.mods.has(target.data.token))) return;
    if (target.data.token) { room.tokens.delete(target.data.token); room.mods.delete(target.data.token); }
    const name = room.users.get(id)?.name;
    target.emit("kicked");
    target.data.kicked = true;
    target.disconnect(true);
    if (name) sys(socket.data.room, `${name} foi removido(a) pelo dono`);
  });

  socket.on("chat", (text) => {
    const room = currentRoom();
    const user = room?.users.get(socket.id);
    const t = String(text || "").trim().slice(0, MAX_MSG_LEN);
    if (!user || !t) return;
    const msg = { id: newId(), uid: user.id, name: user.name, color: user.color, text: t, ts: Date.now() };
    room.owners.set(msg.id, socket.data.token);
    pushMessage(socket.data.room, msg);
  });

  // Imagem no chat (o navegador já reduz o tamanho antes de enviar).
  socket.on("image", ({ data, type, caption } = {}, ack) => {
    const done = typeof ack === "function" ? ack : () => {};
    const room = currentRoom();
    const user = room?.users.get(socket.id);
    if (!user) return done({ error: "Você não está na sala." });
    const now = Date.now();
    if (now - (socket.data.lastImage || 0) < 1500) return done({ error: "Calma, uma imagem de cada vez." });
    const magic = IMAGE_TYPES[type];
    const buf = Buffer.isBuffer(data) ? data : (data instanceof ArrayBuffer ? Buffer.from(data) : null);
    if (!magic || !buf || !buf.length) return done({ error: "Formato não suportado. Use JPG, PNG, GIF ou WEBP." });
    if (buf.length > MAX_IMAGE_BYTES) return done({ error: "Imagem grande demais (máx. 3 MB)." });
    if (!magic.every((b, i) => buf[i] === b)) return done({ error: "Esse arquivo não parece ser uma imagem." });
    socket.data.lastImage = now;
    const id = crypto.randomBytes(12).toString("hex");
    images.set(id, { buf, type });
    imageBytes += buf.length;
    room.images.push(id);
    while (imageBytes > MAX_TOTAL_IMAGE_BYTES && images.size) dropImage(images.keys().next().value);
    const t = String(caption || "").trim().slice(0, MAX_MSG_LEN);
    const msg = { id: newId(), uid: user.id, name: user.name, color: user.color, text: t, image: "/img/" + id, ts: now };
    room.owners.set(msg.id, socket.data.token);
    pushMessage(socket.data.room, msg);
    done({ ok: true });
  });

  // Editar e apagar mensagens (cada um edita as suas; dono e administrador também podem apagar).
  socket.on("msg-edit", ({ id, text } = {}) => {
    const room = currentRoom();
    if (!room?.users.has(socket.id)) return;
    const m = room.history.find((x) => x.id === id);
    const t = String(text || "").trim().slice(0, MAX_MSG_LEN);
    if (!m || m.system || room.owners.get(m.id) !== socket.data.token || (!t && !m.image)) return;
    m.text = t;
    m.edited = true;
    io.to(socket.data.room).emit("msg-update", { id: m.id, text: t, edited: true });
  });
  socket.on("msg-delete", (id) => {
    const room = currentRoom();
    if (!room?.users.has(socket.id)) return;
    const i = room.history.findIndex((x) => x.id === id);
    if (i < 0) return;
    const m = room.history[i];
    const mine = room.owners.get(m.id) === socket.data.token;
    if (m.system || !(mine || canMod())) return;
    room.history.splice(i, 1);
    room.owners.delete(m.id);
    if (m.image) {
      const imgId = m.image.slice(5);
      dropImage(imgId);
      room.images = room.images.filter((x) => x !== imgId);
    }
    io.to(socket.data.room).emit("msg-delete", m.id);
  });

  // Soundboard: toca para quem está no mesmo canal de voz.
  socket.on("sound", (id) => {
    const room = currentRoom();
    const user = room?.users.get(socket.id);
    if (!user || !user.channel || !SOUND_IDS.has(id)) return;
    const now = Date.now();
    const wait = 3000 - (now - (socket.data.lastSound || 0));
    if (wait > 0) { socket.emit("sound-wait", Math.ceil(wait / 1000)); return; }
    socket.data.lastSound = now;
    for (const u of room.users.values()) {
      if (u.channel === user.channel) io.to(u.id).emit("sound", { id, by: user.id, name: user.name });
    }
  });

  socket.on("typing", () => {
    const user = currentRoom()?.users.get(socket.id);
    if (user) socket.to(socket.data.room).emit("typing", { id: user.id, name: user.name });
  });

  // Chamar atenção (tremer a tela + som), com intervalo para não virar spam.
  socket.on("nudge", (to) => {
    const room = currentRoom();
    const user = room?.users.get(socket.id);
    if (!user) return;
    const now = Date.now();
    const wait = 8000 - (now - (socket.data.lastNudge || 0));
    if (wait > 0) { socket.emit("nudge-wait", Math.ceil(wait / 1000)); return; }
    const r = socket.data.room;
    const payload = { id: user.id, name: user.name, color: user.color };
    if (to && to !== socket.id && room.users.has(to)) {
      socket.data.lastNudge = now;
      io.to(to).emit("nudge", payload);
      sys(r, `${user.name} chamou a atenção de ${room.users.get(to).name}`);
    } else if (!to && room.users.size > 1) {
      socket.data.lastNudge = now;
      socket.to(r).emit("nudge", { ...payload, all: true });
      sys(r, `${user.name} chamou a atenção de todo mundo`);
    }
  });

  // Só o administrador fecha a sala de vez.
  socket.on("close-room", () => {
    if (!socket.data.isAdmin) return;
    const r = socket.data.room;
    const room = rooms.get(r);
    if (!room) return;
    rooms.delete(r);
    for (const id of room.images) dropImage(id);
    for (const id of room.pending.keys()) {
      const s = io.sockets.sockets.get(id);
      if (s) { s.data.waiting = null; s.emit("denied", "A sala foi fechada pelo administrador."); }
    }
    for (const id of room.users.keys()) {
      const s = io.sockets.sockets.get(id);
      if (!s) continue;
      s.data.room = null;
      s.emit("room-closed");
      s.disconnect(true);
    }
  });

  // Dono cria e apaga canais de voz.
  socket.on("channel-add", (name) => {
    if (!isHost()) return;
    const room = currentRoom();
    const n = cleanName(String(name || "")).slice(0, 30);
    if (!n || room.channels.length >= MAX_CHANNELS) return;
    if (room.channels.some((c) => c.name.toLowerCase() === n.toLowerCase())) return;
    room.channels.push({ id: "c-" + crypto.randomBytes(4).toString("hex"), name: n });
    io.to(socket.data.room).emit("channels", room.channels);
    sys(socket.data.room, `Canal de voz "${n}" criado`);
  });
  socket.on("channel-remove", (id) => {
    if (!isHost()) return;
    const room = currentRoom();
    const r = socket.data.room;
    const ch = room.channels.find((c) => c.id === id);
    if (!ch || room.channels.length <= 1) return;
    room.channels = room.channels.filter((c) => c !== ch);
    for (const u of room.users.values()) {
      if (u.channel !== ch.id) continue;
      u.channel = null; u.inVoice = false; u.sharing = false;
      io.to(u.id).emit("channel-closed");
    }
    io.to(r).emit("channels", room.channels);
    broadcastUsers(r);
    sys(r, `Canal de voz "${ch.name}" apagado`);
  });

  // Estado de voz/tela do usuário (inclui o canal de voz em que está).
  socket.on("state", (patch = {}) => {
    const room = currentRoom();
    const user = room?.users.get(socket.id);
    if (!user) return;
    const r = socket.data.room;
    const before = { channel: user.channel, sharing: user.sharing };
    if ("channel" in patch) {
      const ch = patch.channel && room.channels.find((c) => c.id === patch.channel);
      user.channel = ch ? ch.id : null;
    }
    user.inVoice = !!user.channel;
    for (const k of ["muted", "deafened", "sharing"]) if (k in patch) user[k] = !!patch[k];
    if (patch.status && typeof patch.status === "object") {
      const mode = ["online", "away", "dnd"].includes(patch.status.mode) ? patch.status.mode : "online";
      user.status = { mode, text: String(patch.status.text || "").replace(/\s+/g, " ").trim().slice(0, 40) };
    }
    for (const k of ["micStreamId", "screenStreamId"]) {
      if (k in patch) user[k] = patch[k] ? String(patch[k]).slice(0, 100) : null;
    }
    broadcastUsers(r);
    const chName = (id) => room.channels.find((c) => c.id === id)?.name || "um canal";
    if (user.channel && user.channel !== before.channel) sys(r, `${user.name} entrou no canal ${chName(user.channel)}`);
    if (!user.channel && before.channel) sys(r, `${user.name} saiu da voz`);
    if (!before.sharing && user.sharing) sys(r, `${user.name} começou a compartilhar a tela`);
  });

  // Repasse de sinalização WebRTC só entre membros da mesma sala.
  socket.on("signal", ({ to, description, candidate } = {}) => {
    const room = currentRoom();
    if (!room?.users.has(socket.id) || !room.users.has(to)) return;
    io.to(to).emit("signal", { from: socket.id, description, candidate });
  });

  socket.on("disconnect", () => {
    // Estava esperando na porta.
    if (socket.data.waiting) {
      rooms.get(socket.data.waiting)?.pending.delete(socket.id);
      sendKnocks(socket.data.waiting);
      return;
    }
    const r = socket.data.room;
    const room = r && rooms.get(r);
    const user = room?.users.get(socket.id);
    if (!room || !user) return;
    room.users.delete(socket.id);
    io.to(r).emit("peer-left", socket.id);
    if (room.users.size === 0) {
      // Sala vazia: avisa quem estava esperando na porta.
      for (const id of room.pending.keys()) {
        const s = io.sockets.sockets.get(id);
        if (s) { s.data.waiting = null; s.emit("denied", room.persistent ? "Ninguém está na sala agora. Tente de novo mais tarde." : "A sala foi fechada."); }
      }
      room.pending.clear();
      if (room.persistent) {
        // Sala do administrador continua aberta (com histórico) até ele fechar.
        room.hostId = null;
        sys(r, `${user.name} saiu da sala`);
      } else {
        for (const id of room.images) dropImage(id);
        rooms.delete(r);
      }
      return;
    }
    if (room.hostId === socket.id) {
      // Passa a coroa para quem está há mais tempo na sala.
      room.hostId = room.users.keys().next().value;
      sys(r, `${room.users.get(room.hostId).name} agora é o dono da sala`);
      sendKnocks(r);
    }
    broadcastUsers(r);
    if (!socket.data.kicked) sys(r, `${user.name} saiu da sala`);
  });
});

// Robô que mantém o servidor acordado: a cada 10 minutos ele acessa o próprio endereço público,
// assim o plano grátis do Render não "dorme" e as salas não somem. Desligue com KEEP_AWAKE=0.
const SELF_URL = process.env.RENDER_EXTERNAL_URL;
if (SELF_URL && process.env.KEEP_AWAKE !== "0") {
  setInterval(() => { fetch(SELF_URL + "/healthz").catch(() => {}); }, 10 * 60 * 1000);
  console.log("Robô acordado ligado: " + SELF_URL + "/healthz a cada 10 minutos");
}

server.listen(PORT, () => {
  console.log(`Resenha rodando em http://localhost:${PORT}`);
});
