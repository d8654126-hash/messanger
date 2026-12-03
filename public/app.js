'use strict';

const $ = id => document.getElementById(id);
const state = { me: null, token: null, socket: null, users: [], peer: null, unread: new Map() };
const rtc = { pc: null, stream: null, callId: null, video: false, incoming: null, mic: true, cam: true };

// Адрес сервера. В браузере — текущий хост; в приложениях (Electron/Android)
// подставляется глобальная переменная из config.js / нативного моста.
const SERVER = (typeof window.MESSENGER_SERVER === 'string' && window.MESSENGER_SERVER)
  ? window.MESSENGER_SERVER.replace(/\/$/, '')
  : '';

// STUN + публичный тестовый TURN от OpenRelay — нужен для звонков
// через интернет, когда оба собеседника за NAT.
const ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:openrelay.metered.ca:80' },
  {
    urls: 'turn:openrelay.metered.ca:80',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
  {
    urls: 'turn:openrelay.metered.ca:443',
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

function toast(msg) {
  $('toast').textContent = msg;
  $('toast').classList.remove('hidden');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $('toast').classList.add('hidden'), 2500);
}

/* ---------- Авторизация ---------- */
$('registerBtn').onclick = async () => {
  const body = { username: $('authUser').value, password: $('authPass').value };
  const r = await fetch(SERVER + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json();
  $('authError').textContent = j.error || '';
  if (j.ok) toast('Регистрация выполнена — нажмите «Войти»');
};

$('authForm').onsubmit = async e => {
  e.preventDefault();
  const r = await fetch(SERVER + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: $('authUser').value, password: $('authPass').value }),
  });
  const j = await r.json();
  if (j.error) return $('authError').textContent = j.error;
  state.me = j;
  state.token = j.token;
  start();
};

$('logout').onclick = () => location.reload();

/* ---------- Socket ---------- */
function start() {
  $('auth').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('myName').textContent = state.me.username;
  $('myAvatar').textContent = state.me.username[0];

  const s = io(SERVER, {
    auth: { token: state.token },
    transports: ['websocket', 'polling'],
    reconnection: true,
  });
  state.socket = s;
  s.on('connect', () => {
    s.emit('users', null, users => { state.users = users; renderUsers(); });
  });
  s.on('connect_error', err => {
    toast('Нет связи с сервером — повторяю подключение…');
    console.warn('socket connect_error:', err.message);
  });
  s.on('disconnect', reason => { if (reason !== 'io client disconnect') toast('Соединение потеряно'); });
  s.on('presence', ids => {
    state.users.forEach(u => u.online = ids.includes(u.id));
    renderUsers();
    if (state.peer) $('peerStatus').textContent = peerOnline() ? 'в сети' : 'не в сети';
  });
  s.on('message', msg => {
    if (state.peer && msg.senderId === state.peer.id) {
      appendMessage(msg);
    } else {
      state.unread.set(msg.senderId, (state.unread.get(msg.senderId) || 0) + 1);
      renderUsers();
      toast(`Сообщение от ${msg.senderName}`);
    }
  });
  s.on('call:incoming', data => showIncoming(data));
  s.on('call:signal', async ({ data }) => {
    if (!rtc.pc) return;
    try {
      if (data.description) await rtc.pc.setRemoteDescription(data.description);
      for (const c of data.candidates || []) {
        try { await rtc.pc.addIceCandidate(c); } catch (_) {}
      }
      if (data.description?.type === 'offer') {
        const answer = await rtc.pc.createAnswer();
        await rtc.pc.setLocalDescription(answer);
        signal({ description: rtc.pc.localDescription });
      }
    } catch (err) { console.error(err); }
  });
  s.on('call:ended', ({ reason }) => {
    endCall();
    toast(reason === 'declined' ? 'Звонок отклонён' : 'Звонок завершён');
  });
}

function peerOnline() {
  return state.users.find(u => u.id === state.peer?.id)?.online;
}

/* ---------- Список людей ---------- */
function renderUsers() {
  const q = $('search').value.toLowerCase();
  const list = $('userList');
  list.innerHTML = '';
  state.users.filter(u => u.username.toLowerCase().includes(q)).forEach(u => {
    const row = document.createElement('div');
    row.className = 'user-row' + (state.peer?.id === u.id ? ' active' : '');
    const unread = state.unread.get(u.id);
    row.innerHTML = `
      <div class="avatar">${escapeHtml(u.username[0])}</div>
      <div><b>${escapeHtml(u.username)}</b><small>${u.online ? 'в сети' : 'не в сети'}</small></div>
      <span class="dot ${u.online ? 'on' : ''}"></span>
      ${unread ? `<span class="unread">${unread}</span>` : ''}`;
    row.onclick = () => openChat(u);
    list.appendChild(row);
  });
}
$('search').oninput = renderUsers;
$('backBtn').onclick = () => $('app').classList.remove('show-chat');

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------- Чат ---------- */
function openChat(user) {
  state.peer = user;
  state.unread.delete(user.id);
  renderUsers();
  $('chatHead').classList.remove('hidden');
  $('msgForm').classList.remove('hidden');
  $('emptyChat').classList.add('hidden');
  $('peerName').textContent = user.username;
  $('peerAvatar').textContent = user.username[0];
  $('peerStatus').textContent = user.online ? 'в сети' : 'не в сети';
  $('app').classList.add('show-chat');
  $('messages').innerHTML = '';
  state.socket.emit('history', { withUserId: user.id }, msgs => {
    msgs.forEach(appendMessage);
    scroll();
  });
}

function appendMessage(msg) {
  const div = document.createElement('div');
  div.className = 'msg' + (msg.senderId === state.me.userId ? ' mine' : '');
  const time = (msg.created || '').slice(11, 16) || new Date().toTimeString().slice(0, 5);
  div.innerHTML = `${escapeHtml(msg.text)}<span class="time">${time}</span>`;
  $('messages').appendChild(div);
  scroll();
}
function scroll() { $('messages').scrollTop = $('messages').scrollHeight; }

$('msgForm').onsubmit = e => {
  e.preventDefault();
  const text = $('msgInput').value.trim();
  if (!text || !state.peer) return;
  state.socket.emit('message', { toUserId: state.peer.id, text });
  $('msgInput').value = '';
};

/* ---------- WebRTC звонки ---------- */
function signal(data) {
  state.socket.emit('call:signal', { toUserId: rtc.peerId, callId: rtc.callId, data });
}

async function startCall(video) {
  if (!state.peer || !peerOnline()) return toast('Собеседник не в сети');
  rtc.callId = crypto.randomUUID();
  rtc.video = video;
  rtc.peerId = state.peer.id;
  $('callTitle').textContent = `${video ? 'Видеозвонок' : 'Аудиозвонок'} с ${state.peer.username}`;
  $('callOverlay').classList.remove('hidden');
  await makePeerConnection();
  state.socket.emit('call:invite', { toUserId: rtc.peerId, callId: rtc.callId, video });
  const offer = await rtc.pc.createOffer();
  await rtc.pc.setLocalDescription(offer);
  signal({ description: rtc.pc.localDescription });
}
$('callAudio').onclick = () => startCall(false);
$('callVideo').onclick = () => startCall(true);

async function makePeerConnection() {
  rtc.stream = await navigator.mediaDevices.getUserMedia({
    audio: true, video: rtc.video ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
  });
  $('localVideo').srcObject = rtc.stream;
  $('remoteVideo').srcObject = new MediaStream();
  rtc.pc = new RTCPeerConnection({ iceServers: ICE });
  rtc.stream.getTracks().forEach(t => rtc.pc.addTrack(t, rtc.stream));
  rtc.pc.ontrack = e => {
    $('remoteVideo').srcObject = e.streams[0];
    $('callStatus').textContent = rtc.video ? 'Видеозвонок' : 'Аудиозвонок · соединение установлено';
  };
  rtc.pc.onicecandidate = e => { if (e.candidate) signal({ candidates: [e.candidate] }); };
  rtc.pc.onconnectionstatechange = () => {
    if (rtc.pc.connectionState === 'failed') { toast('Соединение прервано'); endCall(); }
  };
}

function showIncoming(data) {
  rtc.incoming = data;
  rtc.callId = data.callId;
  rtc.video = data.video;
  rtc.peerId = data.fromId;
  $('incomingName').textContent = `${data.fromName} звонит`;
  $('incomingKind').textContent = data.video ? 'Видеозвонок' : 'Аудиозвонок';
  $('incoming').classList.remove('hidden');
}

$('acceptCall').onclick = async () => {
  $('incoming').classList.add('hidden');
  $('callTitle').textContent = `${rtc.video ? 'Видеозвонок' : 'Аудиозвонок'} с ${rtc.incoming.fromName}`;
  $('callOverlay').classList.remove('hidden');
  await makePeerConnection();
  // Offer придёт через сигналинг; answer отправляется в обработчике call:signal
};
$('declineCall').onclick = () => {
  state.socket.emit('call:decline', { toUserId: rtc.peerId, callId: rtc.callId });
  $('incoming').classList.add('hidden');
};

$('endCall').onclick = () => {
  state.socket.emit('call:end', { toUserId: rtc.peerId, callId: rtc.callId });
  endCall();
};
$('toggleMic').onclick = () => {
  rtc.mic = !rtc.mic;
  rtc.stream?.getAudioTracks().forEach(t => t.enabled = rtc.mic);
  $('toggleMic').classList.toggle('off', !rtc.mic);
};
$('toggleCam').onclick = () => {
  rtc.cam = !rtc.cam;
  rtc.stream?.getVideoTracks().forEach(t => t.enabled = rtc.cam);
  $('toggleCam').classList.toggle('off', !rtc.cam);
};

function endCall() {
  try { rtc.pc?.close(); } catch (_) {}
  rtc.stream?.getTracks().forEach(t => t.stop());
  rtc.pc = null; rtc.stream = null; rtc.callId = null;
  $('remoteVideo').srcObject = null;
  $('localVideo').srcObject = null;
  $('callOverlay').classList.add('hidden');
  $('incoming').classList.add('hidden');
  $('callStatus').textContent = '';
  $('toggleMic').classList.remove('off');
  $('toggleCam').classList.remove('off');
  rtc.mic = rtc.cam = true;
}
