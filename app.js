// Resenha — cliente: chat, voz (WebRTC em malha) e compartilhamento de tela.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const socket = io({ autoConnect: false });

  // ---------- Estado ----------
  let myId = null, roomName = null, myName = null, joined = false, amAdmin = false;
  let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  const users = new Map();          // id -> usuário público
  const peers = new Map();          // id -> { pc, polite, makingOffer, ignoreOffer, mic: [], screen: [] }
  const remoteStreams = new Map();  // peerId -> Map(streamId -> MediaStream)
  const mediaEls = new Map();       // streamId -> elemento (audio ou tile)
  const volumes = new Map();        // peerId -> volume 0..1
  let micStream = null, screenStream = null;
  let inVoice = false, muted = false, deafened = false;
  let myChannel = null, channels = [];
  const boosts = new Map();         // streamId -> ganho acima de 100%
  const myMsgs = new Set();         // ids das minhas mensagens
  let loadingHistory = false;
  let hidePreview = false;          // esconde a prévia da minha tela (evita o espelho infinito)
  let rawMic = null, micSrc = null, gateNode = null, gateReady = false;

  // Preferências guardadas neste navegador.
  const prefs = (() => { try { return JSON.parse(localStorage.getItem("resenha-prefs")) || {}; } catch { return {}; } })();
  prefs.sens ??= 0;
  prefs.sbVol ??= 70;
  prefs.vols ??= {};
  prefs.status ??= { mode: "online", text: "" };
  const savePrefs = () => { try { localStorage.setItem("resenha-prefs", JSON.stringify(prefs)); } catch {} };
  const dnd = () => prefs.status.mode === "dnd";
  const thr = () => prefs.sens / 100 * 0.15;
  let audioCtx = null;
  const analysers = new Map();      // chave (peerId ou "me") -> { an, data, src, streamId }
  const speaking = new Set();
  const openVolume = new Set();

  // ---------- Utilidades ----------
  const toastEl = $("toast");
  let toastTimer;
  function toast(text, ms = 2600) {
    toastEl.textContent = text;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), ms);
  }
  const svg = (id, cls) => `<svg${cls ? ` class="${cls}"` : ""}><use href="#${id}"/></svg>`;
  const initial = (name) => (name || "?").trim().charAt(0).toUpperCase();
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  function avatarEl(user, size) {
    const a = document.createElement("span");
    a.className = "avatar";
    a.dataset.uid = user.id || user.uid || "";
    a.style.background = user.color || "#888";
    a.textContent = initial(user.name);
    if (size) { a.style.width = a.style.height = size + "px"; }
    if (speaking.has(a.dataset.uid)) a.classList.add("speaking");
    return a;
  }

  // ---------- Tema claro/escuro (escuro é o padrão) ----------
  function applyThemeIcon() {
    const dark = document.documentElement.dataset.theme !== "light";
    $("themeBtn").innerHTML = svg(dark ? "i-sun" : "i-moon");
    $("themeBtn").title = dark ? "Mudar para o modo claro" : "Mudar para o modo escuro";
  }
  $("themeBtn").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("resenha-tema", next); } catch {}
    applyThemeIcon();
  });
  applyThemeIcon();

  // ---------- Entrada ----------
  const params = new URLSearchParams(location.search);
  $("roomInput").value = params.get("sala") || "";
  try { $("nameInput").value = localStorage.getItem("resenha-nome") || ""; } catch {}
  if (!$("roomInput").value) $("roomInput").value = "sala-" + Math.random().toString(36).slice(2, 7);
  ($("nameInput").value ? $("roomInput") : $("nameInput")).focus();

  $("joinForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    myName = $("nameInput").value.trim();
    roomName = $("roomInput").value.trim();
    if (!myName || !roomName) return;
    try { localStorage.setItem("resenha-nome", myName); } catch {}
    $("joinError").textContent = "";
    ensureCtx(); // libera o som de alerta (o navegador exige um clique antes)
    try { if ("Notification" in window && Notification.permission === "default") Notification.requestPermission(); } catch {}
    try {
      const cfg = await fetch("/config").then((r) => r.json());
      if (cfg?.iceServers?.length) iceServers = cfg.iceServers;
    } catch {}
    socket.connect();
  });

  // Mesmo formato de nome de sala que o servidor usa.
  const cleanRoom = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const tokenKey = () => "resenha-acesso-" + cleanRoom(roomName);
  const getToken = () => { try { return localStorage.getItem(tokenKey()); } catch { return null; } };
  const getAdminKey = () => {
    const v = $("adminKey").value.trim();
    if (v) return v;
    try { return localStorage.getItem("resenha-admin") || ""; } catch { return ""; }
  };
  const setToken = (t) => { try { t ? localStorage.setItem(tokenKey(), t) : localStorage.removeItem(tokenKey()); } catch {} };

  function showLobby(error) {
    $("app").hidden = true;
    $("lobby").hidden = false;
    $("waitBox").hidden = true;
    $("joinFields").hidden = false;
    $("joinError").textContent = error || "";
  }
  function showWaiting() {
    $("joinFields").hidden = true;
    $("waitBox").hidden = false;
    $("waitRoom").textContent = cleanRoom(roomName);
  }
  $("cancelWait").addEventListener("click", () => {
    socket.emit("cancel-wait");
    socket.disconnect();
    showLobby();
  });

  socket.on("connect", () => {
    if (!myName) return;
    // Primeira entrada ou reconexão: (re)entra na sala.
    for (const id of [...peers.keys()]) closePeer(id);
    socket.emit("join", { room: roomName, name: myName, token: getToken(), adminKey: getAdminKey() }, (res) => {
      if (res?.badKey) { try { localStorage.removeItem("resenha-admin"); } catch {} }
      if (res?.admin) {
        // Guarda a chave neste computador para não precisar digitar de novo.
        const v = $("adminKey").value.trim();
        if (v) { try { localStorage.setItem("resenha-admin", v); } catch {} }
        $("adminKey").value = "";
      }
      if (!res || res.error) {
        socket.disconnect();
        if (joined) { leaveRoomLocally(); }
        showLobby(res?.error || "Não foi possível entrar.");
        return;
      }
      if (res.waiting) { showWaiting(); return; }
      amAdmin = !!res.admin;
      onJoined(res);
    });
  });
  socket.on("admitted", onJoined);
  socket.on("denied", (why) => {
    socket.disconnect();
    showLobby(why || "Sua entrada não foi liberada.");
  });
  socket.on("room-closed", () => {
    setToken(null);
    socket.disconnect();
    leaveRoomLocally();
    showLobby("A sala foi fechada pelo administrador.");
  });
  socket.on("kicked", () => {
    setToken(null);
    socket.disconnect();
    leaveRoomLocally();
    showLobby("Você foi removido(a) da sala pelo dono.");
  });
  socket.on("disconnect", (reason) => {
    if (joined && reason !== "io client disconnect" && reason !== "io server disconnect") toast("Conexão perdida… tentando reconectar", 4000);
  });

  function onJoined(res) {
    const wasJoined = joined;
    joined = true;
    myId = res.me.id;
    roomName = res.room;
    setToken(res.token);
    channels = res.channels || [];
    (res.mine || []).forEach((id) => myMsgs.add(id));
    setUsers(res.users);
    if (!wasJoined) {
      showApp();
      $("messages").innerHTML = "";
      lastMsg = null;
      loadingHistory = true;
      res.history.forEach((m) => addMessage(m));
      loadingHistory = false;
    } else {
      toast("Reconectado");
    }
    for (const u of res.users) if (u.id !== myId) getPeer(u.id);
    if (inVoice) { if (channels.some((c) => c.id === myChannel)) sendState(); else leaveVoice(); }
    else sendState();
  }

  // Sai da sala só deste lado (depois de ser removido ou se a sala recusar a volta).
  function leaveRoomLocally() {
    if (inVoice) leaveVoice();
    for (const id of [...peers.keys()]) closePeer(id);
    remoteStreams.clear();
    users.clear();
    renderMedia();
    renderKnocks([]);
    joined = false;
  }

  // ---------- Porteiro: pedidos para entrar (só o dono vê) ----------
  socket.on("knocks", renderKnocks);
  let knownKnocks = new Set();
  function renderKnocks(list) {
    const box = $("knocks");
    box.innerHTML = "";
    const ids = new Set(list.map((k) => k.id));
    if (list.some((k) => !knownKnocks.has(k.id))) {
      toast("Tem gente querendo entrar na sala");
      beep();
    }
    knownKnocks = ids;
    for (const k of list) {
      const card = document.createElement("div");
      card.className = "knock";
      const txt = document.createElement("p");
      const b = document.createElement("strong");
      b.textContent = k.name;
      txt.append(b, " quer entrar na sala");
      const row = document.createElement("div");
      row.className = "knock-row";
      const no = document.createElement("button");
      no.textContent = "Recusar";
      no.addEventListener("click", () => socket.emit("answer", { id: k.id, allow: false }));
      const yes = document.createElement("button");
      yes.className = "primary";
      yes.textContent = "Permitir";
      yes.addEventListener("click", () => socket.emit("answer", { id: k.id, allow: true }));
      row.append(no, yes);
      card.append(txt, row);
      box.append(card);
    }
  }
  // Som quando alguém entra/sai da sala ou do seu canal de voz (como no Discord).
  function playPresenceSounds(prev) {
    if (!joined || !prev.size || deafened) return;
    let up = false, down = false;
    for (const [id, u] of users) {
      if (id === myId) continue;
      const p = prev.get(id);
      if (!p) up = true;
      else if (myChannel && u.channel === myChannel && p.channel !== myChannel) up = true;
      else if (myChannel && p.channel === myChannel && u.channel !== myChannel) down = true;
    }
    for (const id of prev.keys()) if (id !== myId && !users.has(id)) down = true;
    if (up) chime([660, 880]);
    else if (down) chime([660, 440]);
  }
  function chime(freqs) {
    if (deafened || dnd()) return;
    const ctx = ensureCtx();
    if (!ctx) return;
    try {
      const t0 = ctx.currentTime + 0.02;
      freqs.forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = "sine"; o.frequency.value = f;
        const t = t0 + i * 0.12;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
        o.connect(g); g.connect(ctx.destination);
        o.start(t); o.stop(t + 0.24);
      });
    } catch {}
  }
  function beep() {
    const ctx = ensureCtx();
    if (!ctx) return;
    try {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; g.gain.value = 0.08;
      o.connect(g); g.connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + 0.15);
    } catch {}
  }

  function showApp() {
    $("lobby").hidden = true;
    $("app").hidden = false;
    $("roomTitle").textContent = roomName;
    $("topTitle").textContent = "# " + roomName;
    document.title = roomName + " · Resenha";
    history.replaceState(null, "", location.pathname + "?sala=" + encodeURIComponent(roomName));
    $("meName").textContent = myName;
    const me = users.get(myId);
    if (me) $("meDot").replaceWith(Object.assign(avatarEl(me), { id: "meDot" }));
    renderMe();
    $("chatInput").focus();
  }

  // ---------- Usuários ----------
  function setUsers(list) {
    const prev = new Map(users);
    users.clear();
    for (const u of list) users.set(u.id, u);
    playPresenceSounds(prev);
    renderMembers();
    syncAllPeers();
    renderMedia();
  }
  socket.on("users", setUsers);
  socket.on("peer-joined", (u) => { getPeer(u.id); });
  socket.on("peer-left", (id) => {
    closePeer(id);
    remoteStreams.delete(id);
    renderMedia();
  });

  function renderMembers() {
    const all = [...users.values()];
    const amHost = !!users.get(myId)?.isHost;
    const box = $("channelList");
    box.innerHTML = "";
    for (const ch of channels) {
      const inCh = all.filter((u) => u.channel === ch.id);
      const sec = document.createElement("div");
      sec.className = "channel" + (ch.id === myChannel ? " active" : "");
      // Soltar aqui alguém que o dono está arrastando move a pessoa para este canal.
      sec.addEventListener("dragover", (e) => {
        if (!e.dataTransfer.types.includes("text/x-resenha-user")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        sec.classList.add("drop");
      });
      sec.addEventListener("dragleave", (e) => { if (!sec.contains(e.relatedTarget)) sec.classList.remove("drop"); });
      sec.addEventListener("drop", (e) => {
        const id = e.dataTransfer.getData("text/x-resenha-user");
        sec.classList.remove("drop");
        document.body.classList.remove("dragging-user");
        if (!id) return;
        e.preventDefault();
        socket.emit("move", { id, channel: ch.id });
      });
      const head = document.createElement("div");
      head.className = "ch-head";
      const btn = document.createElement("button");
      btn.className = "ch-join";
      btn.innerHTML = svg("i-vol");
      const label = document.createElement("span");
      label.className = "ch-name";
      label.textContent = ch.name;
      btn.append(label);
      if (inCh.length) {
        const c = document.createElement("span");
        c.className = "ch-count";
        c.textContent = inCh.length;
        btn.append(c);
      }
      btn.title = ch.id === myChannel ? "Você está neste canal" : "Entrar no canal " + ch.name;
      btn.addEventListener("click", () => joinChannel(ch.id));
      head.append(btn);
      if (amHost && channels.length > 1) {
        const del = document.createElement("button");
        del.className = "ch-del";
        del.textContent = "×";
        del.title = "Apagar o canal " + ch.name;
        del.setAttribute("aria-label", del.title);
        del.addEventListener("click", () => {
          if (del.dataset.armed) { socket.emit("channel-remove", ch.id); return; }
          del.dataset.armed = "1";
          del.textContent = "Apagar?";
          setTimeout(() => { if (del.isConnected) { delete del.dataset.armed; del.textContent = "×"; } }, 3000);
        });
        head.append(del);
      }
      sec.append(head);
      if (inCh.length) {
        const ul = document.createElement("ul");
        ul.className = "members";
        fillList(ul, inCh, true);
        sec.append(ul);
      }
      box.append(sec);
    }
    $("addChannel").hidden = !amHost;
    $("closeRoomBtn").hidden = !amAdmin;
    const chat = all.filter((u) => !u.channel);
    $("chatCount").textContent = chat.length ? `— ${chat.length}` : "";
    fillList($("chatList"), chat, false);
  }

  // ---------- Canais de voz ----------
  function setChannels(list) {
    channels = list || [];
    if (myChannel && !channels.some((c) => c.id === myChannel)) leaveVoice();
    renderMembers();
    renderControls();
  }
  socket.on("channels", setChannels);
  socket.on("moved", ({ channel, by }) => {
    const ch = channels.find((c) => c.id === channel);
    const name = ch ? ch.name : "outro canal";
    if (inVoice) {
      joinChannel(channel);
      toast(`${by} moveu você para ${name}`, 3500);
      return;
    }
    // Fora da voz: vira um convite, porque o navegador exige um clique para liberar o microfone.
    const box = $("invites");
    box.innerHTML = "";
    const card = document.createElement("div");
    card.className = "knock";
    const p = document.createElement("p");
    const b = document.createElement("strong");
    b.textContent = by;
    p.append(b, ` chamou você para o canal ${name}`);
    const row = document.createElement("div");
    row.className = "knock-row";
    const no = document.createElement("button");
    no.textContent = "Agora não";
    no.addEventListener("click", () => { box.innerHTML = ""; });
    const yes = document.createElement("button");
    yes.className = "primary";
    yes.textContent = "Entrar";
    yes.addEventListener("click", () => { box.innerHTML = ""; joinChannel(channel); });
    row.append(no, yes);
    card.append(p, row);
    box.append(card);
    chime([660, 880]);
  });

  // ---------- Permissões e menu da pessoa ----------
  const isBoss = () => amAdmin || !!users.get(myId)?.isHost;
  function canModerate() { return isBoss() || !!users.get(myId)?.mod; }
  const ctxMenu = $("ctxMenu");
  function closeCtx() { ctxMenu.hidden = true; ctxMenu.innerHTML = ""; }
  document.addEventListener("click", (e) => { if (!ctxMenu.hidden && !ctxMenu.contains(e.target)) closeCtx(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !ctxMenu.hidden) closeCtx(); });
  window.addEventListener("blur", () => { if (!ctxMenu.hidden) closeCtx(); });
  function openCtx(u, x, y) {
    ctxMenu.innerHTML = "";
    const boss = isBoss(), mod = canModerate();
    const add = (label, fn, cls) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      if (cls) b.className = cls;
      b.addEventListener("click", (e) => { e.stopPropagation(); fn(b); });
      ctxMenu.append(b);
    };
    const head = (text, cls) => {
      const d = document.createElement("div");
      d.className = cls;
      d.textContent = text;
      ctxMenu.append(d);
    };
    head(u.name, "ctx-title");
    if (inVoice && u.channel === myChannel) add("Ajustar volume", () => { openVolume.add(u.id); renderMembers(); closeCtx(); });
    add("Chamar atenção", () => { socket.emit("nudge", u.id); closeCtx(); });
    if (mod) {
      head(u.channel ? "Mover para" : "Chamar para o canal", "ctx-sub");
      for (const ch of channels) {
        if (ch.id === u.channel) continue;
        add(ch.name, () => { socket.emit("move", { id: u.id, channel: ch.id }); closeCtx(); }, "ctx-ch");
      }
    }
    if (boss && !u.isHost) add(u.mod ? "Tirar moderador" : "Tornar moderador", () => { socket.emit("set-mod", { id: u.id, on: !u.mod }); closeCtx(); });
    if (mod && !u.isHost && (boss || !u.mod)) {
      add("Remover da sala", (b) => {
        if (b.dataset.armed) { socket.emit("kick", u.id); closeCtx(); return; }
        b.dataset.armed = "1";
        b.textContent = "Clique de novo para remover";
      }, "ctx-danger");
    }
    ctxMenu.hidden = false;
    const r = ctxMenu.getBoundingClientRect();
    ctxMenu.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + "px";
    ctxMenu.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + "px";
  }
  socket.on("channel-closed", () => {
    if (inVoice) leaveVoice();
    toast("O canal em que você estava foi apagado pelo dono.", 4000);
  });
  $("closeRoomBtn").addEventListener("click", () => {
    const b = $("closeRoomBtn");
    if (b.dataset.armed) { socket.emit("close-room"); return; }
    b.dataset.armed = "1";
    b.textContent = "Clique de novo para fechar a sala para todos";
    setTimeout(() => { delete b.dataset.armed; b.textContent = "Fechar sala"; }, 4000);
  });
  $("addChannel").addEventListener("submit", (e) => {
    e.preventDefault();
    const i = $("channelName");
    const n = i.value.trim();
    if (!n) return;
    socket.emit("channel-add", n);
    i.value = "";
  });
  function fillList(ul, list, isVoice) {
    ul.innerHTML = "";
    if (!list.length) {
      const li = document.createElement("li");
      li.className = "muted small";
      li.textContent = isVoice ? "Ninguém na voz ainda" : "—";
      ul.append(li);
      return;
    }
    for (const u of list) {
      const li = document.createElement("li");
      const av = avatarEl(u);
      if (u.status?.mode) av.dataset.st = u.status.mode;
      li.append(av);
      const info = document.createElement("span");
      info.className = "info";
      const nm = document.createElement("span");
      nm.className = "nm";
      nm.textContent = u.name + (u.id === myId ? " (você)" : "");
      info.append(nm);
      const stText = u.status?.text || (u.status?.mode === "away" ? "Ausente" : u.status?.mode === "dnd" ? "Não perturbe" : "");
      if (stText) {
        const st = document.createElement("small");
        st.className = "st";
        st.textContent = stText;
        info.append(st);
      }
      li.append(info);
      if (u.isHost) {
        const crown = document.createElement("span");
        crown.className = "crown";
        crown.title = "Dono da sala";
        crown.innerHTML = svg("i-crown");
        li.append(crown);
      }
      if (u.mod && !u.isHost) {
        const mb = document.createElement("span");
        mb.className = "modb";
        mb.title = "Moderador(a)";
        mb.innerHTML = svg("i-shield");
        li.append(mb);
      }
      if (u.sharing) {
        const live = document.createElement("span");
        live.className = "live";
        live.textContent = "AO VIVO";
        li.append(live);
      }
      const icons = document.createElement("span");
      icons.className = "icons";
      if (u.muted || u.deafened) icons.insertAdjacentHTML("beforeend", svg("i-mic-off", "off"));
      if (u.deafened) icons.insertAdjacentHTML("beforeend", svg("i-head-off", "off"));
      li.append(icons);
      // Dono, administrador ou moderador pode arrastar a pessoa para um canal.
      if (u.id !== myId && canModerate()) {
        li.draggable = true;
        li.classList.add("can-drag");
        li.addEventListener("dragstart", (e) => {
          e.dataTransfer.setData("text/x-resenha-user", u.id);
          e.dataTransfer.effectAllowed = "move";
          document.body.classList.add("dragging-user");
        });
        li.addEventListener("dragend", () => document.body.classList.remove("dragging-user"));
      }
      // Chamar a atenção dessa pessoa.
      if (u.id !== myId) {
        const nudge = document.createElement("button");
        nudge.className = "nudge";
        nudge.innerHTML = svg("i-bell");
        nudge.title = "Chamar a atenção de " + u.name;
        nudge.setAttribute("aria-label", nudge.title);
        nudge.addEventListener("click", (e) => {
          e.stopPropagation();
          socket.emit("nudge", u.id);
        });
        li.append(nudge);
      }
      // Menu da pessoa: botão "⋯" ou botão direito no nome.
      if (u.id !== myId) {
        const more = document.createElement("button");
        more.className = "more";
        more.textContent = "⋯";
        more.title = "Mais opções";
        more.setAttribute("aria-label", "Mais opções para " + u.name);
        more.addEventListener("click", (e) => {
          e.stopPropagation();
          const r = more.getBoundingClientRect();
          openCtx(u, r.left, r.bottom + 4);
        });
        li.append(more);
        li.addEventListener("contextmenu", (e) => { e.preventDefault(); openCtx(u, e.clientX, e.clientY); });
      }
      // Volume individual (clique no nome de quem está na voz).
      if (isVoice && u.id !== myId && inVoice && u.channel === myChannel) {
        li.style.cursor = "pointer";
        li.title = "Clique para ajustar o volume de " + u.name;
        const toggleVol = (e) => {
          if (e.target.tagName === "INPUT") return;
          e.preventDefault();
          openVolume.has(u.id) ? openVolume.delete(u.id) : openVolume.add(u.id);
          renderMembers();
        };
        li.addEventListener("click", toggleVol);
        if (openVolume.has(u.id)) {
          li.classList.add("has-vol");
          const r = document.createElement("input");
          r.type = "range"; r.min = "0"; r.max = "200"; r.className = "vol";
          r.value = String(Math.round((volumes.get(u.id) ?? prefs.vols[u.name] ?? 1) * 100));
          r.setAttribute("aria-label", "Volume de " + u.name);
          const pct = document.createElement("span");
          pct.className = "vol-pct";
          pct.textContent = r.value + "%";
          r.addEventListener("input", () => {
            const v = r.value / 100;
            volumes.set(u.id, v);
            prefs.vols[u.name] = v; // lembra o volume desse amigo
            savePrefs();
            pct.textContent = r.value + "%";
            applyVolumes();
          });
          li.append(r, pct);
        }
      }
      ul.append(li);
    }
  }

  // ---------- Chat ----------
  let lastMsg = null;
  socket.on("message", addMessage);

  function addMessage(m) {
    const list = $("messages");
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
    const li = document.createElement("li");
    if (m.system) {
      li.className = "msg sys";
      li.textContent = `${m.text} · ${fmtTime(m.ts)}`;
      lastMsg = null;
    } else {
      const cont = lastMsg && lastMsg.uid === m.uid && m.ts - lastMsg.ts < 5 * 60e3;
      li.className = "msg" + (cont ? " cont" : "");
      li.dataset.id = m.id;
      li._m = m;
      if (m.uid === myId) myMsgs.add(m.id);
      li.append(avatarEl({ id: m.uid, name: m.name, color: m.color }, 36));
      const head = document.createElement("div");
      head.className = "head";
      const who = document.createElement("span");
      who.className = "who"; who.style.color = m.color; who.textContent = m.name;
      const time = document.createElement("span");
      time.className = "time"; time.textContent = fmtTime(m.ts);
      head.append(who, time);
      li.append(head);
      if (typeof m.image === "string" && /^\/img\/[a-f0-9]+$/.test(m.image)) {
        const pic = document.createElement("button");
        pic.type = "button";
        pic.className = "pic";
        pic.title = "Ver imagem";
        const img = document.createElement("img");
        img.src = m.image;
        img.decoding = "async";
        img.alt = "Imagem enviada por " + m.name;
        img.addEventListener("load", () => { if (nearBottom || m.uid === myId) list.scrollTop = list.scrollHeight; });
        img.addEventListener("error", () => {
          const gone = document.createElement("div");
          gone.className = "pic-gone";
          gone.textContent = "Imagem indisponível";
          pic.replaceWith(gone);
        });
        pic.append(img);
        pic.addEventListener("click", () => openViewer(m.image, img.alt));
        li.append(pic);
      }
      renderBody(li, m);
      li.append(msgTools(li, m));
      if (mentionsMe(m)) {
        li.classList.add("mentioned");
        if (!loadingHistory) onMentioned(m);
      }
      lastMsg = m;
    }
    list.append(li);
    while (list.children.length > 200) list.firstElementChild.remove(); // página leve
    if (nearBottom || m.uid === myId) list.scrollTop = list.scrollHeight;
  }

  // Texto, links e vídeos de uma mensagem (usado também quando ela é editada).
  function renderBody(li, m) {
    li.querySelector(":scope > .body")?.remove();
    li.querySelector(":scope > .embeds")?.remove();
    const head = li.querySelector(":scope > .head");
    head.querySelector(".edited")?.remove();
    if (m.edited) {
      const e = document.createElement("span");
      e.className = "edited";
      e.textContent = "(editado)";
      head.append(e);
    }
    if (!m.text) return;
    const body = document.createElement("div");
    body.className = "body";
    const urls = linkify(m.text, body);
    head.after(body);
    const wrap = document.createElement("div");
    wrap.className = "embeds";
    let n = 0;
    for (const u of urls) {
      const em = embedFor(u);
      if (em) { wrap.append(em); if (++n >= 2) break; }
    }
    if (n) li.append(wrap);
  }

  // Botões de editar/apagar que aparecem ao passar o mouse.
  function msgTools(li, m) {
    const tools = document.createElement("div");
    tools.className = "msg-tools";
    const mine = myMsgs.has(m.id);
    if (mine) {
      const ed = document.createElement("button");
      ed.type = "button";
      ed.textContent = "Editar";
      ed.addEventListener("click", () => startEdit(li));
      tools.append(ed);
    }
    if (mine || canModerate()) {
      const del = document.createElement("button");
      del.type = "button";
      del.textContent = "Apagar";
      del.addEventListener("click", () => {
        if (del.dataset.armed) { socket.emit("msg-delete", m.id); return; }
        del.dataset.armed = "1";
        del.textContent = "Apagar mesmo?";
        setTimeout(() => { if (del.isConnected) { delete del.dataset.armed; del.textContent = "Apagar"; } }, 3000);
      });
      tools.append(del);
    }
    if (!tools.children.length) tools.hidden = true;
    return tools;
  }
  function startEdit(li) {
    const m = li._m;
    if (!m || li.querySelector(".edit-box")) return;
    const box = document.createElement("div");
    box.className = "edit-box";
    const ta = document.createElement("textarea");
    ta.value = m.text || "";
    ta.maxLength = 2000;
    ta.rows = 2;
    const hint = document.createElement("small");
    hint.textContent = "Enter salva · Esc cancela";
    box.append(ta, hint);
    const body = li.querySelector(":scope > .body");
    if (body) body.replaceWith(box); else li.querySelector(":scope > .head").after(box);
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    const done = (save) => {
      const t = ta.value.trim();
      if (save && t !== (m.text || "") && (t || m.image)) socket.emit("msg-edit", { id: m.id, text: t });
      box.remove();
      renderBody(li, m);
    };
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); done(true); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(false); }
    });
  }
  const msgEl = (id) => [...$("messages").children].find((x) => x.dataset.id === id);
  socket.on("msg-update", ({ id, text, edited }) => {
    const li = msgEl(id);
    if (!li?._m) return;
    li._m.text = text;
    li._m.edited = edited;
    if (!li.querySelector(".edit-box")) renderBody(li, li._m);
  });
  socket.on("msg-delete", (id) => {
    const li = msgEl(id);
    if (!li) return;
    const next = li.nextElementSibling;
    if (!li.classList.contains("cont") && next?.classList.contains("cont")) next.classList.remove("cont");
    li.remove();
  });

  // @menções: destaca no texto e avisa quem foi mencionado.
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const myNick = () => users.get(myId)?.name || myName || "";
  function appendText(el, text) {
    if (!text) return;
    const names = [...new Set([...users.values()].map((u) => u.name))].sort((a, b) => b.length - a.length).map(escRe);
    const re = new RegExp(`@(${["todos", "everyone", ...names].join("|")})(?![\\p{L}\\p{N}_])`, "giu");
    let last = 0;
    for (const mt of text.matchAll(re)) {
      el.append(document.createTextNode(text.slice(last, mt.index)));
      const s = document.createElement("span");
      s.className = "mention";
      s.textContent = mt[0];
      const who = mt[1].toLowerCase();
      if (who === myNick().toLowerCase() || who === "todos" || who === "everyone") s.classList.add("me");
      el.append(s);
      last = mt.index + mt[0].length;
    }
    el.append(document.createTextNode(text.slice(last)));
  }
  function mentionsMe(m) {
    if (!m.text || m.uid === myId || !myNick()) return false;
    return new RegExp(`@(${escRe(myNick())}|todos|everyone)(?![\\p{L}\\p{N}_])`, "iu").test(m.text);
  }
  function onMentioned(m) {
    const msg = `${m.name} mencionou você`;
    toast(msg, 4000);
    if (!dnd()) chime([988, 1319, 988]);
    if (document.hidden) {
      flashTitle(`@ ${m.name} mencionou você`);
      try {
        if (!dnd() && Notification.permission === "granted") {
          const n = new Notification("Resenha", { body: `${m.name}: ${m.text.slice(0, 120)}`, tag: "resenha-mencao" });
          n.onclick = () => { window.focus(); n.close(); };
        }
      } catch {}
    }
  }

  const URL_RE = /(https?:\/\/[^\s<>"']+)/g;
  function linkify(text, el) {
    const urls = [];
    let last = 0;
    for (const match of text.matchAll(URL_RE)) {
      let url = match[0].replace(/[),.!?;:]+$/, "");
      appendText(el, text.slice(last, match.index));
      const a = document.createElement("a");
      a.href = url; a.textContent = url; a.target = "_blank"; a.rel = "noopener noreferrer";
      el.append(a);
      urls.push(url);
      last = match.index + url.length;
    }
    appendText(el, text.slice(last));
    return urls;
  }

  function parseTime(t) {
    if (!t) return 0;
    if (/^\d+$/.test(t)) return +t;
    const m = t.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/);
    return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
  }
  // O player só é carregado quando a pessoa clica: cada player aberto pesa muito na memória.
  function frame(src, thumb) {
    const d = document.createElement("div");
    d.className = "embed";
    const cover = document.createElement("button");
    cover.type = "button";
    cover.className = "embed-cover";
    if (thumb) cover.style.backgroundImage = `url("${thumb}")`;
    const lab = document.createElement("span");
    lab.innerHTML = svg("i-play");
    lab.append("Assistir aqui");
    cover.append(lab);
    cover.addEventListener("click", () => {
      const f = document.createElement("iframe");
      f.src = src;
      f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
      f.referrerPolicy = "strict-origin-when-cross-origin";
      cover.replaceWith(f);
    });
    d.append(cover);
    return d;
  }
  function embedFor(raw) {
    let u;
    try { u = new URL(raw); } catch { return null; }
    const host = u.hostname.replace(/^www\.|^m\./, "");
    const parts = u.pathname.split("/").filter(Boolean);
    const okId = (s) => s && /^[\w-]+$/.test(s);
    // YouTube
    let yt = null;
    if (host === "youtu.be") yt = parts[0];
    else if (host === "youtube.com" || host === "music.youtube.com") {
      if (parts[0] === "watch") yt = u.searchParams.get("v");
      else if (["shorts", "live", "embed"].includes(parts[0])) yt = parts[1];
    }
    if (okId(yt)) {
      const start = parseTime(u.searchParams.get("t") || u.searchParams.get("start"));
      return frame(`https://www.youtube-nocookie.com/embed/${yt}?autoplay=1${start ? "&start=" + start : ""}`, `https://i.ytimg.com/vi/${yt}/hqdefault.jpg`);
    }
    // Twitch
    const parent = encodeURIComponent(location.hostname);
    if (host === "clips.twitch.tv" && okId(parts[0])) return frame(`https://clips.twitch.tv/embed?clip=${parts[0]}&parent=${parent}&autoplay=true`);
    if (host === "twitch.tv") {
      if (parts[1] === "clip" && okId(parts[2])) return frame(`https://clips.twitch.tv/embed?clip=${parts[2]}&parent=${parent}&autoplay=true`);
      if (parts[0] === "videos" && /^\d+$/.test(parts[1] || "")) return frame(`https://player.twitch.tv/?video=${parts[1]}&parent=${parent}&autoplay=true`);
      if (parts.length === 1 && okId(parts[0])) return frame(`https://player.twitch.tv/?channel=${parts[0]}&parent=${parent}&autoplay=true`);
    }
    // Vimeo e Streamable
    if (host === "vimeo.com" && /^\d+$/.test(parts[0] || "")) return frame(`https://player.vimeo.com/video/${parts[0]}?autoplay=1`);
    if (host === "streamable.com" && okId(parts[0])) return frame(`https://streamable.com/e/${parts[0]}?autoplay=1`);
    // Arquivos diretos
    const ext = (u.pathname.split(".").pop() || "").toLowerCase();
    if (["mp4", "webm", "mov", "m4v", "ogv"].includes(ext)) {
      const d = document.createElement("div"); d.className = "embed";
      const v = document.createElement("video");
      v.src = u.href; v.controls = true; v.preload = "none"; v.playsInline = true;
      d.append(v); return d;
    }
    if (["png", "jpg", "jpeg", "gif", "webp"].includes(ext)) {
      const d = document.createElement("div"); d.className = "embed";
      d.style.background = "transparent";
      const img = document.createElement("img");
      img.src = u.href; img.loading = "lazy"; img.alt = "Imagem enviada no chat";
      d.append(img); return d;
    }
    return null;
  }

  // ---------- Imagens ----------
  function openViewer(src, alt) {
    const img = $("viewerImg");
    img.src = src;
    img.alt = alt || "";
    $("viewerOpen").href = src;
    $("viewer").hidden = false;
    $("viewerClose").focus();
  }
  function closeViewer() { $("viewer").hidden = true; $("viewerImg").removeAttribute("src"); }
  $("viewerClose").addEventListener("click", closeViewer);
  $("viewer").addEventListener("click", (e) => { if (e.target.id === "viewer") closeViewer(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("viewer").hidden) closeViewer(); });

  // GIF e imagens pequenas vão como estão; o resto é reduzido para no máximo 1600px.
  async function shrink(file) {
    if (file.type === "image/gif" || (file.size <= 700 * 1024 && ["image/jpeg", "image/png", "image/webp"].includes(file.type))) return file;
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(bmp.width * scale));
    c.height = Math.max(1, Math.round(bmp.height * scale));
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    return await new Promise((r) => c.toBlob(r, "image/jpeg", 0.85));
  }
  async function sendImage(file) {
    if (!file || !file.type.startsWith("image/")) { toast("Isso não é uma imagem."); return; }
    if (file.size > 25 * 1024 * 1024) { toast("Imagem grande demais."); return; }
    let blob;
    try { blob = await shrink(file); } catch { toast("Não consegui abrir essa imagem."); return; }
    if (!blob || blob.size > 3 * 1024 * 1024) { toast(file.type === "image/gif" ? "GIF grande demais (máx. 3 MB)." : "Imagem grande demais."); return; }
    const caption = $("chatInput").value.trim();
    toast("Enviando imagem…", 8000);
    const data = await blob.arrayBuffer();
    await new Promise((resolve) => {
      socket.timeout(30000).emit("image", { data, type: blob.type, caption }, (err, res) => {
        if (err) toast("Não deu para enviar a imagem. Tente de novo.", 4000);
        else if (res?.error) toast(res.error, 4000);
        else {
          toast("Imagem enviada");
          if (caption) { $("chatInput").value = ""; autosize(); }
        }
        resolve();
      });
    });
  }
  // Várias imagens de uma vez vão em fila.
  let imageQueue = Promise.resolve();
  const queueImages = (files) => {
    for (const f of [...files].filter((f) => f.type.startsWith("image/")).slice(0, 5)) {
      imageQueue = imageQueue.then(() => sendImage(f)).then(() => new Promise((r) => setTimeout(r, 1600)));
    }
  };
  $("attachBtn").addEventListener("click", () => $("fileInput").click());
  $("fileInput").addEventListener("change", (e) => { queueImages(e.target.files); e.target.value = ""; });
  $("chatInput").addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (files.length) { e.preventDefault(); queueImages(files); }
  });
  const chatBox = $("chat");
  chatBox.addEventListener("dragover", (e) => {
    if ([...(e.dataTransfer?.types || [])].includes("Files")) { e.preventDefault(); chatBox.classList.add("drop"); }
  });
  chatBox.addEventListener("dragleave", (e) => { if (!chatBox.contains(e.relatedTarget)) chatBox.classList.remove("drop"); });
  chatBox.addEventListener("drop", (e) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    chatBox.classList.remove("drop");
    queueImages(e.dataTransfer.files);
  });

  const input = $("chatInput");
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    socket.emit("chat", text);
    input.value = "";
    autosize();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $("chatForm").requestSubmit();
    }
  });
  let lastTyping = 0;
  input.addEventListener("input", () => {
    autosize();
    if (Date.now() - lastTyping > 2500 && input.value.trim()) {
      lastTyping = Date.now();
      socket.emit("typing");
    }
  });
  function autosize() { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 140) + "px"; }

  const typers = new Map();
  socket.on("typing", ({ id, name }) => {
    clearTimeout(typers.get(id)?.t);
    typers.set(id, { name, t: setTimeout(() => { typers.delete(id); renderTyping(); }, 3500) });
    renderTyping();
  });
  socket.on("message", (m) => { if (m.uid && typers.has(m.uid)) { clearTimeout(typers.get(m.uid).t); typers.delete(m.uid); renderTyping(); } });
  function renderTyping() {
    const names = [...typers.values()].map((t) => t.name);
    $("typing").textContent = !names.length ? "" :
      names.length === 1 ? `${names[0]} está digitando…` :
      names.length < 4 ? `${names.join(", ")} estão digitando…` : "Várias pessoas estão digitando…";
  }

  $("inviteBtn").addEventListener("click", async () => {
    const link = location.origin + location.pathname + "?sala=" + encodeURIComponent(roomName);
    try { await navigator.clipboard.writeText(link); toast("Link copiado! Manda pros amigos."); }
    catch { toast(link, 8000); }
  });
  $("menuBtn").addEventListener("click", () => $("app").classList.toggle("menu-open"));
  $("main").addEventListener("click", (e) => { if (!e.target.closest("#menuBtn")) $("app").classList.remove("menu-open"); });

  // ---------- Autocompletar @nome ----------
  const mbox = $("mentionBox");
  let mItems = [], mIdx = 0, mStart = -1;
  function mentionQuery() {
    const pos = input.selectionStart;
    const before = input.value.slice(0, pos);
    const mt = before.match(/(^|\s)@([^\s@]*)$/);
    return mt ? { start: pos - mt[2].length - 1, q: mt[2].toLowerCase() } : null;
  }
  function hideMentions() { mbox.hidden = true; mItems = []; mIdx = 0; }
  function updateMentions() {
    const mq = mentionQuery();
    if (!mq) return hideMentions();
    const names = [...new Set([...users.values()].filter((u) => u.id !== myId).map((u) => u.name))];
    mItems = ["todos", ...names].filter((n) => n.toLowerCase().includes(mq.q)).slice(0, 8);
    if (!mItems.length) return hideMentions();
    mStart = mq.start;
    mIdx = Math.min(mIdx, mItems.length - 1);
    mbox.innerHTML = "";
    mItems.forEach((n, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mention-opt" + (i === mIdx ? " sel" : "");
      b.textContent = "@" + n + (n === "todos" ? "  (avisa todo mundo)" : "");
      b.addEventListener("mousedown", (e) => { e.preventDefault(); pickMention(i); });
      mbox.append(b);
    });
    mbox.hidden = false;
  }
  function pickMention(i) {
    const n = mItems[i];
    if (!n) return;
    const pos = input.selectionStart;
    input.value = input.value.slice(0, mStart) + "@" + n + " " + input.value.slice(pos);
    const c = mStart + n.length + 2;
    input.setSelectionRange(c, c);
    hideMentions();
    autosize();
    input.focus();
  }
  input.addEventListener("keydown", (e) => {
    if (mbox.hidden) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      mIdx = (mIdx + (e.key === "ArrowDown" ? 1 : -1) + mItems.length) % mItems.length;
      updateMentions();
    } else if (e.key === "Enter" || e.key === "Tab") {
      pickMention(mIdx);
    } else if (e.key === "Escape") {
      hideMentions();
    } else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  input.addEventListener("input", updateMentions);
  input.addEventListener("click", updateMentions);
  input.addEventListener("blur", () => setTimeout(hideMentions, 150));

  // ---------- Chamar atenção ----------
  $("nudgeAllBtn").addEventListener("click", () => socket.emit("nudge", null));
  socket.on("nudge-wait", (s) => toast(`Calma! Espere ${s}s para chamar de novo.`));
  socket.on("nudge", ({ name, all }) => {
    const msg = all ? `${name} está chamando a atenção de todo mundo!` : `${name} está chamando sua atenção!`;
    toast(msg, 4000);
    if (!dnd()) { shake(); alertSound(); }
    try { navigator.vibrate?.([200, 100, 200]); } catch {}
    if (document.hidden) {
      flashTitle(`🔔 ${name} chamou você!`);
      try {
        if (Notification.permission === "granted") {
          const n = new Notification("Resenha", { body: msg, tag: "resenha-alerta" });
          n.onclick = () => { window.focus(); n.close(); };
        }
      } catch {}
    }
  });
  function shake() {
    const b = document.body;
    b.classList.remove("shake");
    void b.offsetWidth; // reinicia a animação
    b.classList.add("shake");
    setTimeout(() => b.classList.remove("shake"), 900);
  }
  function alertSound() {
    const ctx = ensureCtx();
    if (!ctx) return;
    try {
      const t0 = ctx.currentTime + 0.02;
      for (const [dt, f] of [[0, 988], [0.16, 1319], [0.42, 988], [0.58, 1319]]) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = "triangle"; o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t0 + dt);
        g.gain.exponentialRampToValueAtTime(0.3, t0 + dt + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.15);
        o.connect(g); g.connect(ctx.destination);
        o.start(t0 + dt); o.stop(t0 + dt + 0.16);
      }
    } catch {}
  }
  let titleTimer = null;
  const baseTitle = () => (joined ? roomName + " · Resenha" : "Resenha");
  function flashTitle(text) {
    clearInterval(titleTimer);
    let on = false;
    titleTimer = setInterval(() => { document.title = (on = !on) ? text : baseTitle(); }, 900);
  }
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && titleTimer) { clearInterval(titleTimer); titleTimer = null; document.title = baseTitle(); }
  });

  // ---------- WebRTC (negociação "perfeita") ----------
  function getPeer(id) {
    if (id === myId) return null;
    if (peers.has(id)) return peers.get(id);
    const pc = new RTCPeerConnection({ iceServers });
    const p = { pc, polite: myId > id, makingOffer: false, ignoreOffer: false, mic: [], screen: [] };
    peers.set(id, p);

    pc.onnegotiationneeded = async () => {
      try {
        p.makingOffer = true;
        await pc.setLocalDescription();
        socket.emit("signal", { to: id, description: pc.localDescription });
      } catch (err) { console.error(err); }
      finally { p.makingOffer = false; }
    };
    pc.onicecandidate = ({ candidate }) => { if (candidate) socket.emit("signal", { to: id, candidate }); };
    pc.ontrack = ({ track, streams }) => {
      const stream = streams[0] || new MediaStream([track]);
      if (!remoteStreams.has(id)) remoteStreams.set(id, new Map());
      remoteStreams.get(id).set(stream.id, stream);
      stream.onremovetrack = () => {
        if (!stream.getTracks().length) remoteStreams.get(id)?.delete(stream.id);
        renderMedia();
      };
      track.onunmute = renderMedia;
      renderMedia();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") pc.restartIce();
    };
    syncPeer(id);
    return p;
  }

  socket.on("signal", async ({ from, description, candidate }) => {
    const p = getPeer(from);
    if (!p) return;
    const pc = p.pc;
    try {
      if (description) {
        const collision = description.type === "offer" && (p.makingOffer || pc.signalingState !== "stable");
        p.ignoreOffer = !p.polite && collision;
        if (p.ignoreOffer) return;
        await pc.setRemoteDescription(description);
        if (description.type === "offer") {
          await pc.setLocalDescription();
          socket.emit("signal", { to: from, description: pc.localDescription });
        }
      } else if (candidate) {
        try { await pc.addIceCandidate(candidate); }
        catch (err) { if (!p.ignoreOffer) throw err; }
      }
    } catch (err) { console.error("sinalização", err); }
  });

  function closePeer(id) {
    const p = peers.get(id);
    if (!p) return;
    p.pc.close();
    peers.delete(id);
  }

  // Garante que cada conexão envia o que deve: microfone só para quem está na voz,
  // tela para todos da sala.
  function syncPeer(id) {
    const p = peers.get(id);
    if (!p || p.pc.signalingState === "closed") return;
    const u = users.get(id);
    // Áudio e tela só vão para quem está no mesmo canal de voz.
    const same = !!(myChannel && u?.channel === myChannel);
    const wantMic = !!(micStream && same);
    const wantScreen = !!(screenStream && same);
    if (wantMic && !p.mic.length) p.mic = micStream.getTracks().map((t) => p.pc.addTrack(t, micStream));
    if (!wantMic && p.mic.length) { p.mic.forEach((s) => { try { p.pc.removeTrack(s); } catch {} }); p.mic = []; }
    if (wantScreen && !p.screen.length) {
      p.screen = screenStream.getTracks().map((t) => p.pc.addTrack(t, screenStream));
      setTimeout(() => tuneScreenSenders(p), 1500);
    }
    if (!wantScreen && p.screen.length) { p.screen.forEach((s) => { try { p.pc.removeTrack(s); } catch {} }); p.screen = []; }
  }
  function syncAllPeers() { for (const id of peers.keys()) syncPeer(id); }

  async function tuneScreenSenders(p) {
    for (const s of p.screen) {
      if (s.track?.kind !== "video") continue;
      try {
        const prm = s.getParameters();
        if (!prm.encodings?.length) continue;
        prm.encodings[0].maxBitrate = 4_500_000;
        prm.encodings[0].maxFramerate = 60;
        prm.degradationPreference = "maintain-framerate";
        await s.setParameters(prm);
      } catch {}
    }
  }

  // ---------- Mídia recebida ----------
  function renderMedia() {
    const keep = new Set();
    const stage = $("stage");
    const sink = $("audioSink");

    // Minha própria tela (prévia sem áudio)
    // Prévia da minha própria tela (sem som). Com a tela inteira compartilhada ela fica escondida,
    // senão a prévia aparece dentro da própria tela e vira um espelho infinito para todo mundo.
    if (screenStream) {
      keep.add(screenStream.id);
      if (!hidePreview) ensureTile(screenStream, { id: myId, name: "Você" }, true);
      else if (!mediaEls.has(screenStream.id)) {
        const t = document.createElement("div");
        t.className = "tile mine";
        const p = document.createElement("p");
        p.textContent = "Você está compartilhando a tela inteira. Sua prévia foi escondida para não criar o efeito de espelho; seus amigos continuam vendo normalmente.";
        const row = document.createElement("div");
        row.className = "mine-row";
        const show = document.createElement("button");
        show.type = "button";
        show.textContent = "Mostrar prévia mesmo assim";
        show.addEventListener("click", () => setPreview(false));
        const stop = document.createElement("button");
        stop.type = "button";
        stop.className = "danger-btn";
        stop.textContent = "Parar de compartilhar";
        stop.addEventListener("click", () => stopShare(true));
        row.append(show, stop);
        t.append(p, row);
        stage.append(t);
        mediaEls.set(screenStream.id, t);
      }
    }

    for (const [peerId, streams] of remoteStreams) {
      const u = users.get(peerId);
      if (!u) continue;
      for (const stream of streams.values()) {
        const isScreen = stream.id === u.screenStreamId || stream.getVideoTracks().length > 0;
        if (isScreen) {
          if (!u.sharing || u.channel !== myChannel || !stream.getVideoTracks().length) continue;
          keep.add(stream.id);
          ensureTile(stream, u, false);
        } else {
          keep.add(stream.id);
          let a = mediaEls.get(stream.id);
          if (!a) {
            a = document.createElement("audio");
            a.autoplay = true;
            a.dataset.peer = peerId;
            a.srcObject = stream;
            if (canSink && prefs.outId) a.setSinkId(prefs.outId).catch(() => {});
            sink.append(a);
            mediaEls.set(stream.id, a);
            a.play().catch(() => toast("Clique em qualquer lugar para liberar o áudio"));
          }
          watchSpeaking(peerId, stream);
        }
      }
    }
    for (const [sid, el] of mediaEls) {
      if (!keep.has(sid)) {
        el.remove();
        mediaEls.delete(sid);
        const b = boosts.get(sid);
        if (b) { try { b.src.disconnect(); b.gain.disconnect(); } catch {} boosts.delete(sid); }
        for (const [k, v] of analysers) if (v.streamId === sid) { try { v.src.disconnect(); } catch {} analysers.delete(k); }
      }
    }
    applyVolumes();
    stage.hidden = !stage.children.length;
  }

  function ensureTile(stream, user, isMine) {
    let tile = mediaEls.get(stream.id);
    if (tile) {
      tile.querySelector(".label").textContent = isMine ? "Sua tela (prévia)" : `Tela de ${user.name}`;
      return tile;
    }
    tile = document.createElement("div");
    tile.className = "tile";
    tile.dataset.peer = user.id;
    tile.tabIndex = 0;
    const v = document.createElement("video");
    v.autoplay = true; v.playsInline = true; v.muted = isMine;
    v.srcObject = stream;
    if (canSink && prefs.outId) v.setSinkId?.(prefs.outId).catch(() => {});
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = isMine ? "Sua tela (prévia)" : `Tela de ${user.name}`;
    const tools = document.createElement("div");
    tools.className = "tools";
    if (!isMine) {
      const vol = document.createElement("input");
      vol.type = "range"; vol.min = "0"; vol.max = "100"; vol.value = "100";
      vol.title = "Volume do jogo";
      vol.setAttribute("aria-label", "Volume da tela de " + user.name);
      vol.addEventListener("input", () => { v.volume = vol.value / 100; v.muted = vol.value === "0"; });
      tools.append(vol);
    }
    if (isMine) {
      const hide = document.createElement("button");
      hide.className = "stop-share hide-prev";
      hide.textContent = "Esconder prévia";
      hide.addEventListener("click", () => setPreview(true));
      tools.append(hide);
      const stop = document.createElement("button");
      stop.className = "stop-share";
      stop.textContent = "Parar";
      stop.title = "Parar de compartilhar";
      stop.addEventListener("click", () => stopShare(true));
      tools.append(stop);
    }
    const fs = document.createElement("button");
    fs.innerHTML = svg("i-expand");
    fs.title = "Tela cheia";
    fs.addEventListener("click", () => {
      Promise.resolve(document.fullscreenElement ? document.exitFullscreen() : tile.requestFullscreen?.()).catch(() => {});
    });
    tools.append(fs);
    tile.append(v, label, tools);
    tile.addEventListener("dblclick", () => fs.click());
    v.play().catch(() => {
      v.muted = true;
      v.play().catch(() => {});
      const b = document.createElement("button");
      b.className = "unmute";
      b.innerHTML = svg("i-vol") + "Ativar som";
      b.addEventListener("click", () => { v.muted = false; v.play(); b.remove(); });
      tile.append(b);
    });
    $("stage").append(tile);
    mediaEls.set(stream.id, tile);
    return tile;
  }

  // Volume de cada amigo: até 100% pelo próprio player; acima disso passa por um amplificador.
  function applyVolumes() {
    for (const [sid, el] of mediaEls) {
      if (el.tagName !== "AUDIO") continue;
      const u = users.get(el.dataset.peer);
      const vol = volumes.get(el.dataset.peer) ?? prefs.vols[u?.name] ?? 1;
      const off = !inVoice || deafened || vol === 0;
      let b = boosts.get(sid);
      if (vol > 1 && !off) {
        const ctx = ensureCtx();
        if (ctx && !b) {
          try {
            const src = ctx.createMediaStreamSource(el.srcObject);
            const gain = ctx.createGain();
            src.connect(gain);
            gain.connect(ctx.destination);
            b = { src, gain };
            boosts.set(sid, b);
          } catch {}
        }
        if (b) { b.gain.gain.value = vol; el.muted = true; continue; }
      }
      if (b) { try { b.src.disconnect(); b.gain.disconnect(); } catch {} boosts.delete(sid); }
      el.muted = off;
      el.volume = Math.min(1, vol);
    }
  }
  document.addEventListener("click", () => {
    for (const el of mediaEls.values()) if (el.tagName === "AUDIO" && el.paused) el.play().catch(() => {});
  });

  // ---------- Indicador de quem está falando ----------
  function ensureCtx() {
    if (!audioCtx) {
      try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); } catch { return null; }
      if (prefs.outId && audioCtx.setSinkId) audioCtx.setSinkId(prefs.outId).catch(() => {});
    }
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  }
  function watchSpeaking(key, stream) {
    const cur = analysers.get(key);
    if (cur && cur.streamId === stream.id) return;
    if (cur) { try { cur.src.disconnect(); } catch {} }
    const ctx = ensureCtx();
    if (!ctx || !stream.getAudioTracks().length) return;
    try {
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      analysers.set(key, { an, src, data: new Uint8Array(an.fftSize), streamId: stream.id });
    } catch {}
  }
  setInterval(() => {
    // Economiza CPU: não analisa áudio com a aba escondida nem quando ninguém está na voz.
    if (document.hidden || (!analysers.size && !speaking.size)) return;
    let changed = false;
    for (const [key, { an, data }] of analysers) {
      an.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) { const x = (v - 128) / 128; sum += x * x; }
      const rms = Math.sqrt(sum / data.length);
      const uid = key === "me" ? myId : key;
      const u = users.get(uid);
      const talking = key === "me"
        ? !muted && !deafened && rms > Math.max(0.035, prefs.sens ? thr() : 0)
        : rms > 0.035 && !(u?.muted || u?.deafened);
      if (talking !== speaking.has(uid)) { talking ? speaking.add(uid) : speaking.delete(uid); changed = true; }
    }
    // Quem saiu da voz para de aparecer como "falando".
    for (const uid of [...speaking]) {
      if (!analysers.has(uid === myId ? "me" : uid)) { speaking.delete(uid); changed = true; }
    }
    if (changed) {
      document.querySelectorAll(".avatar[data-uid]").forEach((a) => a.classList.toggle("speaking", speaking.has(a.dataset.uid)));
    }
  }, 100);

  // ---------- Microfone com sensibilidade (roda num processador de áudio: funciona com a aba em segundo plano) ----------
  const GATE_SRC = `
class Gate extends AudioWorkletProcessor {
  constructor() { super(); this.thr = 0; this.g = 1; this.hold = 0; this.buf = new Float32Array(128); this.port.onmessage = (e) => { this.thr = e.data.thr || 0; }; }
  process(inputs, outputs) {
    const inp = inputs[0], out = outputs[0];
    if (!inp || !inp.length) return true;
    const ch0 = inp[0], n = ch0.length;
    let s = 0;
    for (let i = 0; i < n; i++) s += ch0[i] * ch0[i];
    const rms = Math.sqrt(s / n);
    if (!this.thr || rms > this.thr) this.hold = sampleRate * 0.35; else this.hold = Math.max(0, this.hold - n);
    const target = this.hold > 0 ? 1 : 0;
    let g = this.g;
    for (let i = 0; i < n; i++) { g += (target - g) * (target > g ? 0.05 : 0.002); this.buf[i] = g; }
    this.g = g;
    for (let c = 0; c < out.length; c++) { const src = inp[c] || ch0, o = out[c]; for (let i = 0; i < n; i++) o[i] = src[i] * this.buf[i]; }
    return true;
  }
}
registerProcessor("resenha-gate", Gate);`;
  const micConstraints = () => ({
    deviceId: prefs.micId ? { exact: prefs.micId } : undefined,
    echoCancellation: true, noiseSuppression: true, autoGainControl: true,
  });
  async function openRawMic() {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
    } catch (err) {
      if (!prefs.micId || (err.name !== "OverconstrainedError" && err.name !== "NotFoundError")) throw err;
      prefs.micId = ""; // o microfone escolhido sumiu: volta para o padrão
      savePrefs();
      return await navigator.mediaDevices.getUserMedia({ audio: micConstraints() });
    }
  }
  const setGate = () => gateNode?.port.postMessage({ thr: prefs.sens ? thr() : 0 });
  function applyMicEnabled() {
    micStream?.getAudioTracks().forEach((t) => (t.enabled = !muted && !deafened));
  }
  // Liga o microfone cru ao filtro de sensibilidade e ao medidor de "falando".
  function wireMic() {
    const ctx = ensureCtx();
    const old = analysers.get("me");
    if (old) { try { old.src.disconnect(); } catch {} analysers.delete("me"); }
    try { micSrc?.disconnect(); } catch {}
    micSrc = null;
    if (!ctx || !rawMic) return;
    micSrc = ctx.createMediaStreamSource(rawMic);
    if (gateNode) micSrc.connect(gateNode);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    micSrc.connect(an);
    analysers.set("me", { an, src: an, data: new Uint8Array(an.fftSize), streamId: "me" });
  }
  async function buildMic() {
    rawMic = await openRawMic();
    const ctx = ensureCtx();
    micStream = rawMic;
    if (ctx?.audioWorklet) {
      try {
        if (!gateReady) {
          await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([GATE_SRC], { type: "application/javascript" })));
          gateReady = true;
        }
        gateNode = new AudioWorkletNode(ctx, "resenha-gate");
        const dest = ctx.createMediaStreamDestination();
        gateNode.connect(dest);
        micStream = dest.stream;
        setGate();
      } catch { gateNode = null; micStream = rawMic; }
    }
    wireMic();
  }
  function stopMic() {
    rawMic?.getTracks().forEach((t) => t.stop());
    if (micStream !== rawMic) micStream?.getTracks().forEach((t) => t.stop());
    try { micSrc?.disconnect(); gateNode?.disconnect(); } catch {}
    rawMic = micSrc = gateNode = micStream = null;
  }
  async function switchMic() {
    let s;
    try { s = await openRawMic(); } catch { toast("Não consegui trocar o microfone."); return; }
    const oldRaw = rawMic;
    rawMic = s;
    if (gateNode) {
      wireMic(); // o que vai para os amigos continua o mesmo, só muda a entrada
    } else {
      const nt = s.getAudioTracks()[0];
      for (const p of peers.values()) for (const snd of p.mic) await snd.replaceTrack(nt).catch(() => {});
      micStream = s;
      wireMic();
    }
    oldRaw?.getTracks().forEach((t) => t.stop());
    applyMicEnabled();
    toast("Microfone trocado");
  }

  // ---------- Configurações (status, microfone, saída de som, sensibilidade, soundboard) ----------
  const canSink = "setSinkId" in HTMLMediaElement.prototype;
  let testStream = null, testSrc = null, testAn = null, hearing = false, meterRaf = 0;
  const ST_LABEL = { online: "Disponível", away: "Ausente", dnd: "Não perturbe" };
  function renderMe() {
    const s = prefs.status;
    $("meStatus").textContent = s.text || ST_LABEL[s.mode] || "";
    $("meDot").dataset.st = s.mode;
  }
  async function fillDevices() {
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      const fill = (sel, kind, cur) => {
        sel.innerHTML = "";
        const o0 = document.createElement("option");
        o0.value = "";
        o0.textContent = "Padrão do sistema";
        sel.append(o0);
        for (const d of list) {
          if (d.kind !== kind || !d.deviceId || d.deviceId === "default" || d.deviceId === "communications") continue;
          const o = document.createElement("option");
          o.value = d.deviceId;
          o.textContent = d.label || (kind === "audioinput" ? "Microfone" : "Saída de som");
          sel.append(o);
        }
        sel.value = cur || "";
        if (sel.value !== (cur || "")) sel.value = "";
      };
      fill($("micSel"), "audioinput", prefs.micId);
      fill($("micQuick"), "audioinput", prefs.micId);
      fill($("outSel"), "audiooutput", prefs.outId);
    } catch {}
    $("outSel").hidden = $("outLbl").hidden = !canSink;
  }
  function stopTest() {
    cancelAnimationFrame(meterRaf);
    try { testSrc?.disconnect(); } catch {}
    testStream?.getTracks().forEach((t) => t.stop());
    testStream = testSrc = testAn = null;
  }
  async function startTest() {
    stopTest();
    const ctx = ensureCtx();
    if (!ctx) return;
    try { testStream = await openRawMic(); } catch { toast("Não consegui abrir o microfone para o teste."); return; }
    if ($("settings").hidden) { stopTest(); return; }
    testSrc = ctx.createMediaStreamSource(testStream);
    testAn = ctx.createAnalyser();
    testAn.fftSize = 512;
    testSrc.connect(testAn);
    if (hearing) testSrc.connect(ctx.destination);
    const data = new Uint8Array(testAn.fftSize);
    const loop = () => {
      if (!testAn) return;
      testAn.getByteTimeDomainData(data);
      let s = 0;
      for (const v of data) { const x = (v - 128) / 128; s += x * x; }
      const rms = Math.sqrt(s / data.length);
      $("meterBar").style.width = Math.min(100, rms / 0.15 * 100) + "%";
      $("meterBar").classList.toggle("open", !prefs.sens || rms > thr());
      meterRaf = requestAnimationFrame(loop);
    };
    loop();
    fillDevices(); // com a permissão dada, os nomes dos aparelhos aparecem
  }
  function renderSettings() {
    $("stMode").value = prefs.status.mode;
    $("stText").value = prefs.status.text;
    $("sens").value = prefs.sens;
    $("sensVal").textContent = prefs.sens ? prefs.sens + "%" : "(desligada: microfone sempre aberto)";
    $("meterMark").hidden = !prefs.sens;
    $("meterMark").style.left = Math.min(100, prefs.sens) + "%";
    $("sbVol").value = prefs.sbVol;
    $("sbMute").checked = !!prefs.sbMute;
    $("hearMe").textContent = hearing ? "Parar de ouvir minha voz" : "Ouvir minha voz (use fone)";
  }
  function closeSettings() { $("settings").hidden = true; hearing = false; stopTest(); }
  $("settingsBtn").addEventListener("click", () => {
    $("settings").hidden = false;
    renderSettings();
    fillDevices();
    startTest();
    $("settingsClose").focus();
  });
  $("settingsClose").addEventListener("click", closeSettings);
  $("settings").addEventListener("click", (e) => { if (e.target.id === "settings") closeSettings(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("settings").hidden) closeSettings(); });
  $("micSel").addEventListener("change", async () => {
    prefs.micId = $("micSel").value;
    savePrefs();
    startTest();
    if (rawMic) await switchMic();
  });
  // Escolha rápida do microfone, direto no painel de voz.
  $("micQuick").addEventListener("change", async () => {
    prefs.micId = $("micQuick").value;
    savePrefs();
    if (rawMic) await switchMic();
    fillDevices();
  });
  navigator.mediaDevices?.addEventListener?.("devicechange", () => fillDevices());
  $("outSel").addEventListener("change", () => {
    prefs.outId = $("outSel").value;
    savePrefs();
    for (const el of mediaEls.values()) {
      const media = el.tagName === "AUDIO" ? el : el.querySelector("video");
      media?.setSinkId?.(prefs.outId).catch(() => {});
    }
    audioCtx?.setSinkId?.(prefs.outId)?.catch?.(() => {});
    chime([660, 880]);
  });
  $("sens").addEventListener("input", () => { prefs.sens = +$("sens").value; savePrefs(); setGate(); renderSettings(); });
  $("hearMe").addEventListener("click", () => { hearing = !hearing; renderSettings(); startTest(); });
  $("sbVol").addEventListener("input", () => { prefs.sbVol = +$("sbVol").value; savePrefs(); });
  $("sbMute").addEventListener("change", () => { prefs.sbMute = $("sbMute").checked; savePrefs(); });
  const saveStatus = () => {
    prefs.status = { mode: $("stMode").value, text: $("stText").value.trim().slice(0, 40) };
    savePrefs();
    renderMe();
    if (joined) sendState();
  };
  $("stMode").addEventListener("change", saveStatus);
  $("stText").addEventListener("change", saveStatus);
  for (const t of ["Jogando CS2", "Jogando LoL", "Volto já", "Só no chat", ""]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = t || "Limpar";
    b.addEventListener("click", () => { $("stText").value = t; saveStatus(); });
    $("stChips").append(b);
  }
  renderMe();

  // ---------- Soundboard (efeitos gerados na hora, sem arquivos: fica leve) ----------
  const SOUNDS = [["buzina", "Buzina"], ["tambor", "Ba dum tss"], ["vitoria", "Vitória"], ["triste", "Triste"],
    ["suspense", "Suspense"], ["moeda", "Moeda"], ["errou", "Errou!"], ["palmas", "Palmas"]];
  function sfx(id) {
    const ctx = ensureCtx();
    if (!ctx) return;
    const out = ctx.createGain();
    out.gain.value = (prefs.sbVol ?? 70) / 100 * 0.5;
    out.connect(ctx.destination);
    const t0 = ctx.currentTime + 0.03;
    const tone = (type, f, start, dur, vol = 1, f2) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type;
      o.frequency.setValueAtTime(f, t0 + start);
      if (f2) o.frequency.exponentialRampToValueAtTime(f2, t0 + start + dur);
      g.gain.setValueAtTime(0.0001, t0 + start);
      g.gain.exponentialRampToValueAtTime(vol, t0 + start + 0.015);
      g.gain.setValueAtTime(vol, t0 + start + dur * 0.7);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur);
      o.connect(g).connect(out);
      o.start(t0 + start);
      o.stop(t0 + start + dur + 0.02);
    };
    const noise = (start, dur, vol = 1, hp = 1000) => {
      const len = Math.ceil(ctx.sampleRate * dur), buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
      s.buffer = buf; f.type = "highpass"; f.frequency.value = hp; g.gain.value = vol;
      s.connect(f).connect(g).connect(out);
      s.start(t0 + start);
    };
    switch (id) {
      case "buzina": for (const s of [0, 0.25, 0.5]) for (const f of [233, 294, 349]) tone("sawtooth", f, s, s === 0.5 ? 0.7 : 0.18, 0.25); break;
      case "tambor": tone("sine", 160, 0, 0.15, 1, 60); tone("sine", 140, 0.22, 0.15, 1, 55); noise(0.45, 0.5, 0.6, 6000); break;
      case "vitoria": [523, 659, 784, 1047].forEach((f, i) => tone("square", f, i * 0.12, i === 3 ? 0.5 : 0.12, 0.25)); break;
      case "triste": [392, 370, 349, 330].forEach((f, i) => tone("sawtooth", f, i * 0.45, i === 3 ? 0.9 : 0.4, 0.3, i === 3 ? 300 : undefined)); break;
      case "suspense": tone("sawtooth", 147, 0, 0.25, 0.4); tone("sawtooth", 139, 0.35, 0.25, 0.4); tone("sawtooth", 131, 0.7, 1.2, 0.45); break;
      case "moeda": tone("square", 988, 0, 0.08, 0.3); tone("square", 1319, 0.08, 0.35, 0.3); break;
      case "errou": tone("square", 140, 0, 0.25, 0.35); tone("square", 110, 0.28, 0.45, 0.35); break;
      case "palmas": for (let i = 0; i < 14; i++) noise(i * 0.07 + Math.random() * 0.03, 0.06, 0.8, 1500); break;
    }
    setTimeout(() => out.disconnect(), 3000);
  }
  const sbBox = $("soundboard");
  for (const [id, name] of SOUNDS) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = name;
    b.addEventListener("click", () => { socket.emit("sound", id); sbBox.hidden = true; });
    sbBox.append(b);
  }
  $("sbBtn").addEventListener("click", (e) => { e.stopPropagation(); sbBox.hidden = !sbBox.hidden; });
  document.addEventListener("click", (e) => {
    if (!sbBox.hidden && !sbBox.contains(e.target) && !e.target.closest("#sbBtn")) sbBox.hidden = true;
  });
  socket.on("sound-wait", (s) => toast(`Espere ${s}s para tocar outro efeito.`));
  socket.on("sound", ({ id, by, name }) => {
    if (deafened || (prefs.sbMute && by !== myId)) return;
    sfx(id);
    const label = SOUNDS.find((x) => x[0] === id)?.[1] || "efeito";
    if (by !== myId) toast(`${name} tocou: ${label}`, 1800);
  });

  // ---------- Controles de voz ----------
  function sendState() {
    socket.emit("state", {
      channel: myChannel, muted, deafened, status: prefs.status,
      sharing: !!screenStream,
      micStreamId: micStream?.id || null,
      screenStreamId: screenStream?.id || null,
    });
  }
  function renderControls() {
    $("joinVoiceBtn").hidden = inVoice;
    const ch = channels.find((c) => c.id === myChannel);
    $("voiceChName").textContent = ch ? "Voz conectada · " + ch.name : "Voz conectada";
    $("voiceControls").hidden = !inVoice;
    $("voiceStatus").hidden = !inVoice;
    $("micPick").hidden = !inVoice;
    const mb = $("muteBtn"), db = $("deafBtn"), sb = $("shareBtn");
    mb.classList.toggle("on", muted || deafened);
    mb.innerHTML = svg(muted || deafened ? "i-mic-off" : "i-mic");
    mb.title = muted ? "Desmutar (Ctrl+M)" : "Mutar microfone (Ctrl+M)";
    db.classList.toggle("on", deafened);
    db.innerHTML = svg(deafened ? "i-head-off" : "i-head");
    db.title = deafened ? "Voltar a ouvir" : "Desligar o som de todos";
    sb.classList.toggle("sharing", !!screenStream);
    sb.title = screenStream ? "Parar de compartilhar" : "Compartilhar tela/jogo";
  }

  // "Entrar na voz" leva para o primeiro canal (Geral).
  $("joinVoiceBtn").addEventListener("click", () => { if (channels[0]) joinChannel(channels[0].id); });

  async function startMic() {
    if (!navigator.mediaDevices?.getUserMedia) {
      toast("Seu navegador não liberou o microfone. Use HTTPS ou localhost.", 5000);
      return false;
    }
    ensureCtx();
    try {
      await buildMic();
    } catch (err) {
      stopMic();
      toast("Não consegui acessar o microfone: " + (err.name === "NotAllowedError" ? "permissão negada." : err.message), 5000);
      return false;
    }
    applyMicEnabled();
    fillDevices(); // com o microfone liberado, os nomes dos aparelhos aparecem
    return true;
  }

  // Entra num canal de voz, ou troca de canal se já estiver em outro.
  let joiningChannel = false;
  async function joinChannel(id) {
    if (id === myChannel || joiningChannel) return;
    if (!micStream) {
      joiningChannel = true;
      const ok = await startMic();
      joiningChannel = false;
      if (!ok) return;
    }
    myChannel = id;
    inVoice = true;
    chime([660, 880]);
    sendState();
    renderControls();
    syncAllPeers();
    applyVolumes();
    renderMembers();
  }

  function leaveVoice() {
    stopShare(false);
    stopMic();
    const me = analysers.get("me");
    if (me) { try { me.src.disconnect(); } catch {} analysers.delete("me"); }
    if (inVoice) chime([660, 440]);
    inVoice = false;
    myChannel = null;
    syncAllPeers();
    sendState();
    renderControls();
    applyVolumes();
    renderMembers();
  }
  $("leaveVoiceBtn").addEventListener("click", leaveVoice);

  function toggleMute() {
    if (!inVoice) return;
    if (deafened) { deafened = false; muted = false; }
    else muted = !muted;
    applyMicEnabled();
    sendState(); renderControls(); applyVolumes();
  }
  $("muteBtn").addEventListener("click", toggleMute);
  $("deafBtn").addEventListener("click", () => {
    deafened = !deafened;
    applyMicEnabled();
    sendState(); renderControls(); applyVolumes();
  });
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "m") { e.preventDefault(); toggleMute(); }
  });

  // ---------- Compartilhar tela ----------
  $("shareBtn").addEventListener("click", async () => {
    if (screenStream) { stopShare(true); return; }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      toast("Compartilhar tela só funciona no computador (Chrome, Edge ou Firefox).", 5000);
      return;
    }
    try {
      screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 60, max: 60 }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: "include",
        selfBrowserSurface: "exclude",
      });
    } catch (err) {
      if (err.name !== "NotAllowedError") toast("Não foi possível compartilhar: " + err.message, 5000);
      return;
    }
    const vt = screenStream.getVideoTracks()[0];
    hidePreview = false;
    if (vt) {
      try { vt.contentHint = "motion"; } catch {}
      vt.addEventListener("ended", () => stopShare(true));
      // Tela inteira (ou a aba do navegador) = espelho infinito: esconde a prévia sozinho.
      const surf = vt.getSettings?.().displaySurface;
      hidePreview = surf === "monitor" || surf === "browser";
    }
    if (!screenStream.getAudioTracks().length) toast("Compartilhando sem o áudio do jogo. Para incluir, marque “compartilhar áudio” ao escolher.", 6000);
    syncAllPeers();
    sendState();
    renderControls();
    renderMedia();
  });

  function setPreview(hidden) {
    hidePreview = hidden;
    if (!screenStream) return;
    mediaEls.get(screenStream.id)?.remove();
    mediaEls.delete(screenStream.id);
    renderMedia();
  }

  function stopShare(notify) {
    if (!screenStream) return;
    screenStream.getTracks().forEach((t) => t.stop());
    const id = screenStream.id;
    screenStream = null;
    const tile = mediaEls.get(id);
    if (tile) { tile.remove(); mediaEls.delete(id); }
    syncAllPeers();
    if (notify) sendState();
    renderControls();
    renderMedia();
  }

  window.addEventListener("beforeunload", () => {
    micStream?.getTracks().forEach((t) => t.stop());
    screenStream?.getTracks().forEach((t) => t.stop());
  });
})();
