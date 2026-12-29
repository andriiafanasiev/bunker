import http from 'node:http';
import os from 'node:os';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomInt } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Room } from './game.js';
import { THEMES, CATS } from './content.js';

const PORT = Number(process.env.PORT) || 3000;
const FILES = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/img/icon.svg': ['img/icon.svg', 'image/svg+xml'],
  '/img/icon-180.png': ['img/icon-180.png', 'image/png'],
  '/img/icon-192.png': ['img/icon-192.png', 'image/png'],
  '/img/icon-512.png': ['img/icon-512.png', 'image/png'],
  '/img/preview.png': ['img/preview.png', 'image/png'],
};
const META = { cats: CATS, themes: Object.entries(THEMES).map(([id, t]) => ({ id, name: t.name, about: t.about, paint: t.paint })) };
const rooms = new Map();
const MAX_ROOMS = 500;

// Кімнати лежать у файлі, тому партія переживає перезапуск сервера
const DIR = process.env.DATA_DIR || fileURLToPath(new URL('./.data', import.meta.url));
const FILE = `${DIR}/rooms.json`;
const dump = () => JSON.stringify([...rooms.values()]);
let saveTimer = null;
function save() {
  saveTimer ??= setTimeout(async () => {
    try { await mkdir(DIR, { recursive: true }); await writeFile(`${FILE}.tmp`, dump(), { mode: 0o600 }); await rename(`${FILE}.tmp`, FILE); }
    catch (e) { console.error('Не вдалося зберегти кімнати:', e.message); }
    saveTimer = null;
  }, 1000);
}
function load() {
  let list = [];
  try { list = JSON.parse(readFileSync(FILE, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') console.error('Не вдалося прочитати кімнати:', e.message); }
  for (const d of list) {
    try { const r = Room.restore(d, () => broadcast(r)); rooms.set(r.code, r); }
    catch (e) { console.error(`Кімнату ${d?.code} не відновлено:`, e.message); }
  }
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  try { mkdirSync(DIR, { recursive: true }); writeFileSync(FILE, dump(), { mode: 0o600 }); } catch { /* диск недоступний */ }
  process.exit(0);
});

// Месенджерам потрібна повна адреса картинки, тому підставляємо її з запиту
function page(html, req) {
  const host = /^[\w.-]+(:\d+)?$/.test(req.headers.host ?? '') ? req.headers.host : `localhost:${PORT}`;
  const origin = `${/^https\b/.test(req.headers['x-forwarded-proto'] ?? '') ? 'https' : 'http'}://${host}`;
  const code = req.url.match(/[?&]r=(\d{5})(?!\d)/)?.[1];
  const vars = {
    ORIGIN: origin, URL: code ? `${origin}/?r=${code}` : `${origin}/`,
    TITLE: code ? `Бункер: тебе кличуть у кімнату ${code}` : 'Бункер: місць вистачить не всім',
    ABOUT: code ? 'Заходь, отримуй картки й доводь, що зовні має лишитися хтось інший.' : 'Гра для компанії. Відкривайте картки, сперечайтесь і голосуйте, хто лишиться зовні.',
  };
  return html.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k]);
}

const server = http.createServer(async (req, res) => {
  const file = FILES[req.url.split('?')[0]];
  if (!file) { res.writeHead(404).end('404'); return; }
  try {
    const raw = await readFile(new URL(`./public/${file[0]}`, import.meta.url));
    const png = file[1] === 'image/png';
    res.writeHead(200, { 'content-type': png ? file[1] : `${file[1]}; charset=utf-8`, 'cache-control': png ? 'public, max-age=86400' : 'no-cache' });
    res.end(file[0] === 'index.html' ? page(raw.toString(), req) : raw);
  } catch { res.writeHead(500).end('500'); }
});

const wss = new WebSocketServer({ server, maxPayload: 4096 });
const send = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));

function broadcast(room) {
  save();
  for (const ws of wss.clients) {
    if (ws.room !== room) continue;
    if (!room.players.includes(ws.player) || ws.player.left) { send(ws, { t: 'out', why: ws.player.kicked ? 'kick' : 'left' }); ws.room = ws.player = null; continue; }
    send(ws, { t: 'state', s: room.view(ws.player) });
  }
}
const connected = p => [...wss.clients].some(w => w.player === p && w.readyState === 1);

function detach(ws) {
  const { room, player } = ws;
  ws.room = ws.player = null;
  if (!room || connected(player)) return;
  player.online = false;
  broadcast(room);
  setTimeout(() => {
    if (player.online || !room.players.includes(player)) return;
    if (room.hostId === player.id) { room.passHost(); broadcast(room); }
  }, 30000).unref();
}

function attach(ws, room, player) {
  if (ws.room) detach(ws);
  ws.room = room; ws.player = player; player.online = true;
  const host = room.get(room.hostId);
  if (player.id === room.ownerId) room.hostId = player.id;
  else if (!host || host.left) room.passHost();
  send(ws, { t: 'joined', code: room.code, token: player.token });
  broadcast(room);
}

// Телефон міг зникнути без прощання. Питаємо старе з'єднання, чи воно живе:
// мовчить 2 секунди, значить гравець вилетів і місце можна віддати.
async function dropDead(player) {
  const old = [...wss.clients].filter(w => w.player === player);
  await Promise.all(old.map(w => new Promise(done => {
    const t = setTimeout(() => { w.terminate(); detach(w); done(); }, 2000);
    w.once('pong', () => { clearTimeout(t); done(); });
    w.once('close', () => { clearTimeout(t); done(); });
    try { w.ping(); } catch { /* сокет уже закривається, спрацює таймер */ }
  })));
}

function newRoom() {
  if (rooms.size >= MAX_ROOMS) throw new Error('Забагато кімнат, спробуй пізніше');
  let code;
  do code = String(randomInt(10000, 100000)); while (rooms.has(code));
  const room = new Room(code, () => broadcast(room));
  rooms.set(code, room);
  return room;
}

wss.on('connection', ws => {
  ws.live = true;
  ws.on('pong', () => { ws.live = true; });
  ws.on('error', () => {});
  ws.on('close', () => detach(ws));
  send(ws, { t: 'meta', ...META });
  ws.on('message', async raw => {
    try {
      const m = JSON.parse(raw);
      if (!m || typeof m !== 'object') return;
      if (m.t === 'create') {
        if (!String(m.name ?? '').trim()) throw new Error('Впиши ім\'я');
        const room = newRoom();
        return attach(ws, room, room.join(m.name, m.device));
      }
      if (m.t === 'join') {
        const room = rooms.get(String(m.code));
        if (!room) throw new Error('Кімнати з таким кодом немає');
        const old = room.byName(m.name);
        if (old?.online && ws.player !== old && old.device !== m.device) await dropDead(old);
        if (ws.readyState !== 1) return;
        return attach(ws, room, room.join(m.name, m.device));
      }
      if (m.t === 'hi') return send(ws, { t: 'hi' });
      if (m.t === 'resume') {
        const room = rooms.get(String(m.code));
        const p = room?.players.find(x => x.token === m.token && !x.kicked);
        return p ? attach(ws, room, room.back(p)) : send(ws, { t: 'out', why: 'gone' });
      }
      if (!ws.room) return send(ws, { t: 'out', why: 'gone' });
      const { room } = ws;
      room.act(ws.player, m);
      broadcast(room);
    } catch (e) {
      send(ws, { t: 'error', text: e instanceof SyntaxError ? 'Зламане повідомлення' : e.message });
    }
  });
});

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.live) { ws.terminate(); continue; } ws.live = false; ws.ping(); }
}, 25000).unref();
setInterval(() => {
  for (const [code, r] of rooms) {
    const idle = Date.now() - r.touched;
    if (idle > 6 * 3600e3 || (idle > 1800e3 && !r.players.some(p => p.online))) { r.reset(); rooms.delete(code); save(); }
  }
}, 60000).unref();

load();
server.listen(PORT, () => {
  console.log(`Бункер: http://localhost:${PORT}`);
  for (const a of Object.values(os.networkInterfaces()).flat())
    if (a.family === 'IPv4' && !a.internal) console.log(`У твоїй мережі: http://${a.address}:${PORT}`);
});
