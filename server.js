'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const Database = require('better-sqlite3');

const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === 'production';
const app = express();

let server;
if (PROD) {
  // На хостинге (Render/Railway/VPS) платформа сама terminates TLS
  // и forwarding'ит запросы на наш HTTP-порт.
  server = http.createServer(app);
} else {
  // Локально: самоподписанный HTTPS нужен, чтобы телефон разрешил
  // доступ к камере/микрофону (getUserMedia требует защищённый контекст).
  if (!fs.existsSync(path.join(__dirname, 'cert.pem'))) {
    console.error('Нет cert.pem. Запустите: node gen-cert.cjs');
    process.exit(1);
  }
  server = https.createServer({
    key: fs.readFileSync(path.join(__dirname, 'key.pem')),
    cert: fs.readFileSync(path.join(__dirname, 'cert.pem')),
  }, app);

  // Рядом поднимаем HTTP, который просто редиректит на HTTPS.
  http.createServer((req, res) => {
    res.writeHead(301, { Location: `https://${req.headers.host.replace(/:\d+$/, '')}:${PORT}${req.url}` });
    res.end();
  }).listen(PORT + 1, '0.0.0.0');
}
const io = new Server(server, { maxHttpBufferSize: 2e6 });

const dataDir = process.env.DATA_DIR || __dirname;
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, 'data.db'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password TEXT NOT NULL,
    created  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS messages (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL,
    recv_id   INTEGER NOT NULL,
    text      TEXT NOT NULL,
    created   TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY(sender_id) REFERENCES users(id),
    FOREIGN KEY(recv_id)   REFERENCES users(id)
  );
  CREATE INDEX IF NOT EXISTS idx_messages_pair
    ON messages(sender_id, recv_id, id);
`);

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true }));

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

// REST: register / login
app.post('/api/register', express.json(), (req, res) => {
  const username = String(req.body.username || '').trim().slice(0, 32);
  const password = String(req.body.password || '');
  if (username.length < 3 || password.length < 4) {
    return res.status(400).json({ error: 'Имя от 3 символов, пароль от 4' });
  }
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
    return res.status(409).json({ error: 'Это имя уже занято' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('INSERT INTO users (username, password) VALUES (?, ?)')
    .run(username, `${salt}:${hashPassword(password, salt)}`);
  res.json({ ok: true });
});

app.post('/api/login', express.json(), (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user) return res.status(401).json({ error: 'Неверное имя или пароль' });
  const [salt, hash] = user.password.split(':');
  const actual = hashPassword(password, salt);
  if (hash.length !== actual.length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(actual))) {
    return res.status(401).json({ error: 'Неверное имя или пароль' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, user.id);
  res.json({ token, userId: user.id, username: user.username });
});

const sessions = new Map(); // token -> userId
const online = new Map();   // userId -> Set(socket.id)

function authSocket(socket, next) {
  const token = socket.handshake.auth.token;
  const userId = sessions.get(token);
  if (!userId) return next(new Error('unauthorized'));
  socket.data.userId = userId;
  socket.data.username = db.prepare('SELECT username FROM users WHERE id = ?').get(userId).username;
  next();
}
io.use(authSocket);

function broadcastPresence() {
  io.emit('presence', [...online.keys()]);
}

function getHistory(a, b, limit = 50) {
  return db.prepare(`
    SELECT m.id, m.text, m.created, m.sender_id AS senderId,
           m.recv_id AS recvId, u.username AS senderName
    FROM messages m JOIN users u ON u.id = m.sender_id
    WHERE (m.sender_id = ? AND m.recv_id = ?) OR (m.sender_id = ? AND m.recv_id = ?)
    ORDER BY m.id DESC LIMIT ?
  `).all(a, b, b, a, limit).reverse();
}

io.on('connection', (socket) => {
  const me = socket.data.userId;
  if (!online.has(me)) online.set(me, new Set());
  online.get(me).add(socket.id);
  broadcastPresence();

  socket.on('users', (_payload, cb) => {
    const users = db.prepare('SELECT id, username FROM users WHERE id != ? ORDER BY username').all(me);
    cb(users.map(u => ({ ...u, online: online.has(u.id) })));
  });

  socket.on('history', ({ withUserId }, cb) => {
    cb(getHistory(me, withUserId));
  });

  socket.on('message', ({ toUserId, text }) => {
    text = String(text || '').trim().slice(0, 4000);
    if (!text) return;
    if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(toUserId)) return;
    const info = db.prepare('INSERT INTO messages (sender_id, recv_id, text) VALUES (?, ?, ?)')
      .run(me, toUserId, text);
    const payload = {
      id: info.lastInsertRowid, text, created: new Date().toISOString().slice(0, 19).replace('T', ' '),
      senderId: me, recvId: toUserId, senderName: socket.data.username,
    };
    socket.emit('message', payload);
    for (const sid of online.get(toUserId) || []) io.to(sid).emit('message', payload);
  });

  // --- Signaling звонков ---
  socket.on('call:invite', ({ toUserId, callId, video }) => {
    for (const sid of online.get(toUserId) || []) {
      io.to(sid).emit('call:incoming', { fromId: me, fromName: socket.data.username, callId, video });
    }
  });

  socket.on('call:signal', ({ toUserId, callId, data }) => {
    for (const sid of online.get(toUserId) || []) {
      io.to(sid).emit('call:signal', { fromId: me, callId, data });
    }
  });

  socket.on('call:decline', ({ toUserId, callId }) => {
    for (const sid of online.get(toUserId) || []) {
      io.to(sid).emit('call:ended', { callId, reason: 'declined' });
    }
  });

  socket.on('call:end', ({ toUserId, callId }) => {
    for (const sid of online.get(toUserId) || []) {
      io.to(sid).emit('call:ended', { callId, reason: 'ended' });
    }
  });

  socket.on('disconnect', () => {
    const set = online.get(me);
    if (set) {
      set.delete(socket.id);
      if (!set.size) online.delete(me);
    }
    broadcastPresence();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  if (PROD) {
    console.log(`Messenger ready (production) on port ${PORT}`);
  } else {
    console.log(`Messenger ready: https://localhost:${PORT}`);
    console.log(`С телефона (WiFi): https://${localIP()}:${PORT}`);
    console.log('При входе браузер покажет предупреждение о сертификате — нажмите «Продолжить».');
  }
});

function localIP() {
  const os = require('os');
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list) if (ni.family === 'IPv4' && !ni.internal) return ni.address;
  }
  return 'localhost';
}
