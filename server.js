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

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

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
    id: u.id, name: u.name, color: u.color, isHost: room.hostId === u.id, channel: u.channel,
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
  if (room.history.length > MAX_HISTORY) room.history.shift();
  io.to(roomName).emit("message", msg);
}
let seq = 0;
const newId = () => Date.now().toString(36) + (seq++).toString(36);
const sys = (roomName, text) => pushMessage(roomName, { id: newId(), system: true, text, ts: Date.now() });

// Mostra ao dono todos que estão esperando na porta.
function sendKnocks(roomName) {
  const room = rooms.get(roomName);
  if (!room?.hostId) return;
  io.to(room.hostId).emit("knocks", [...room.pending].map(([id, name]) => ({ id, name })));
}

// Coloca um socket para dentro da sala e devolve os dados iniciais.
function admit(socket, roomName, name, token) {
  const room = rooms.get(roomName);
  const used = new Set([...room.users.values()].map((u) => u.color));
  const color = COLORS.find((c) => !used.has(c)) || COLORS[room.users.size % COLORS.length];
  const user = {
    id: socket.id, name, color,
    channel: null, inVoice: false, muted: false, deafened: false, sharing: false,
    micStreamId: null, screenStreamId: null,
  };
  if (!room.hostId) room.hostId = socket.id;
  if (!token || !room.tokens.has(token)) token = crypto.randomBytes(16).toString("hex");
  room.tokens.set(token, name);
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
  };
}

io.on("connection", (socket) => {
  const currentRoom = () => (socket.data.room ? rooms.get(socket.data.room) : null);
  const isHost = () => currentRoom()?.hostId === socket.id;

  socket.on("join", ({ room, name, token } = {}, ack) => {
    if (typeof ack !== "function" || socket.data.room || socket.data.waiting) return;
    const r = cleanRoom(room);
    const n = cleanName(name);
    if (!r || !n) return ack({ error: "Informe seu apelido e o nome da sala." });

    let roomObj = rooms.get(r);
    if (!roomObj) {
      // Sala nova: quem cria vira o dono.
      roomObj = {
        users: new Map(), history: [], hostId: null, pending: new Map(), tokens: new Map(),
        channels: DEFAULT_CHANNELS.map((c) => ({ ...c })),
      };
      rooms.set(r, roomObj);
      return ack(admit(socket, r, n, null));
    }
    if (roomObj.users.size >= MAX_USERS) return ack({ error: `A sala está cheia (máx. ${MAX_USERS}).` });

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
    if (!isHost()) return;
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

  // Dono remove alguém da sala (e cancela o acesso salvo dessa pessoa).
  socket.on("kick", (id) => {
    if (!isHost() || id === socket.id) return;
    const target = io.sockets.sockets.get(id);
    if (!target || target.data.room !== socket.data.room) return;
    const room = currentRoom();
    if (target.data.token) room.tokens.delete(target.data.token);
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
    pushMessage(socket.data.room, { id: newId(), uid: user.id, name: user.name, color: user.color, text: t, ts: Date.now() });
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
      // Sala vazia: fecha a sala, avisa quem estava esperando e descarta o histórico.
      for (const id of room.pending.keys()) {
        const s = io.sockets.sockets.get(id);
        if (s) { s.data.waiting = null; s.emit("denied", "A sala foi fechada."); }
      }
      rooms.delete(r);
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

server.listen(PORT, () => {
  console.log(`Resenha rodando em http://localhost:${PORT}`);
});
