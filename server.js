import http from 'node:http';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { randomInt, randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { Room } from './game.js';
import { openStore, StoreError } from './store.js';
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

// Кімнати, гравці яких підключені саме до цієї копії сервера: { socks, rev, room, timer }
const hubs = new Map();
const probes = new Set(); // чекаємо відповіді, чи живе старе з'єднання
const store = openStore({
  state: (code, rev, json) => { if (hubs.get(code)?.rev < rev) deliver(code, rev, Room.restore(JSON.parse(json))); },
  probe: (code, pid) => { for (const ws of hubs.get(code)?.socks ?? []) if (ws.pid === pid) checkAlive(ws, code, pid); },
  pong: (code, pid) => { for (const p of probes) if (p.code === code && p.pid === pid) p.done(true); },
});
const log = e => console.error(e instanceof StoreError ? e.message : e);
const member = ws => `${ws.pid}:${ws.id}`;
const ttl = room => room.players.some(p => p.online) ? 6 * 3600 : 1800;

function deliver(code, rev, room) {
  const hub = hubs.get(code);
  if (!hub || rev <= hub.rev) return;
  Object.assign(hub, { rev, room });
  for (const ws of hub.socks) tell(ws, hub);
  arm(code, hub);
}

function tell(ws, hub) {
  const p = hub.room.get(ws.pid);
  if (p && !p.left) return send(ws, { t: 'state', s: hub.room.view(p) });
  send(ws, { t: 'out', why: hub.room.kicked.includes(ws.pid) ? 'kick' : 'left' });
  unlink(ws).catch(log);
}

function arm(code, hub, wait = 0) {
  clearTimeout(hub.timer);
  if (hub.room?.endsAt && hub.socks.size) hub.timer = setTimeout(() => {
    change(code, room => room.tick()).then(() => arm(code, hub, 200), e => { log(e); arm(code, hub, 2000); });
  }, Math.max(wait, hub.room.endsAt - Date.now() + 30));
}

// Прочитати кімнату, змінити й записати. Якщо інша копія встигла раніше, пробуємо на свіжих даних.
// fn повертає false, коли змінювати нічого.
async function change(code, fn) {
  for (let i = 0; i < 40; i++) {
    const cur = await store.get(code);
    if (!cur) return null;
    const room = Room.restore(JSON.parse(cur.json));
    if (await fn(room) === false) { deliver(code, cur.rev, Room.restore(JSON.parse(cur.json))); return room; }
    if (await store.set(code, cur.rev, JSON.stringify(room), ttl(room))) { deliver(code, cur.rev + 1, room); return room; }
    await new Promise(r => setTimeout(r, 5 + randomInt(10 + 5 * Math.min(i, 10))));
  }
  throw new StoreError('Забагато дій одночасно, спробуй ще раз');
}

function hubFor(code) {
  let hub = hubs.get(code);
  if (!hub) { hub = { socks: new Set(), rev: 0, room: null, timer: null, joining: 0 }; hubs.set(code, hub); hub.ready = store.watch(code); }
  return hub;
}
function release(code, hub) {
  if (hub.socks.size || hub.joining || hubs.get(code) !== hub) return;
  clearTimeout(hub.timer);
  hubs.delete(code);
  store.unwatch(code).catch(log);
}

// Прибрати з'єднання з кімнати, нічого не кажучи іншим
async function unlink(ws) {
  const { code } = ws, m = member(ws), hub = hubs.get(code);
  ws.code = ws.pid = null;
  if (hub) { hub.socks.delete(ws); release(code, hub); }
  await store.drop(code, m);
}

async function detach(ws) {
  const { code, pid } = ws;
  if (!code) return;
  await unlink(ws);
  await change(code, async room => {
    const p = room.get(pid);
    if (!p?.online || (await store.beat(code, [])).live.has(pid)) return false;
    room.offline(p);
  });
}

// Посадити з'єднання в кімнату. find знаходить або додає гравця.
async function attach(ws, code, find) {
  await detach(ws);
  const hub = hubFor(code);
  hub.joining++;
  let p, seated = false;
  try {
    await hub.ready;
    const room = await change(code, async room => {
      p = find(room);
      if (!p) return false;
      room.arrive(p, (await store.beat(code, [`${p.id}:${ws.id}`])).live);
    });
    if (!room || !p) return false;
    ws.code = code; ws.pid = p.id;
    hub.socks.add(ws);
    send(ws, { t: 'joined', code, token: p.token });
    tell(ws, hub);
    arm(code, hub);
    seated = true;
  } finally {
    hub.joining--;
    if (!seated) release(code, hub);
  }
  if (ws.readyState !== 1) await detach(ws); // зник, поки сідав
  return true;
}

// Телефон міг зникнути без прощання. Питаємо старе з'єднання, на якій би копії сервера воно не було:
// мовчить 2 секунди, значить гравець вилетів і місце можна віддати.
function checkAlive(ws, code, pid) {
  const t = setTimeout(() => ws.terminate(), 2000);
  ws.once('pong', () => { clearTimeout(t); store.pong(code, pid).catch(log); });
  ws.once('close', () => clearTimeout(t));
  try { ws.ping(); } catch { /* сокет уже закривається, спрацює таймер */ }
}
async function isAlive(code, pid) {
  const hub = hubFor(code);
  hub.joining++;
  try {
    await hub.ready;
    return await new Promise((ok, bad) => {
      const p = { code, pid, done: v => { clearTimeout(t); probes.delete(p); ok(v); } };
      const t = setTimeout(() => p.done(false), 2400);
      probes.add(p);
      store.probe(code, pid).catch(e => { p.done(false); bad(e); });
    });
  } finally { hub.joining--; release(code, hub); }
}

async function newRoom() {
  for (let i = 0; i < 30; i++) {
    const code = String(randomInt(10000, 100000));
    if (await store.create(code, JSON.stringify(new Room(code)), 1800)) return code;
  }
  throw new Error('Забагато кімнат, спробуй пізніше');
}

async function handle(ws, m) {
  if (m.t === 'create') {
    if (!String(m.name ?? '').trim()) throw new Error('Впиши ім\'я');
    return attach(ws, await newRoom(), room => room.join(m.name, m.device));
  }
  if (m.t === 'join') {
    const code = String(m.code), cur = /^\d{5}$/.test(code) && await store.get(code);
    if (!cur) throw new Error('Кімнати з таким кодом немає');
    const old = Room.restore(JSON.parse(cur.json)).byName(m.name);
    const dead = old?.online && ws.pid !== old.id && old.device !== m.device && !await isAlive(code, old.id) ? old.id : null;
    if (ws.readyState !== 1) return;
    if (!await attach(ws, code, room => {
      if (dead && room.get(dead)) room.offline(room.get(dead));
      return room.join(m.name, m.device);
    })) throw new Error('Кімнати з таким кодом немає');
    return;
  }
  if (m.t === 'resume') {
    const code = String(m.code);
    const ok = /^\d{5}$/.test(code) && await attach(ws, code, room => {
      const p = room.players.find(x => x.token === m.token && !x.kicked);
      return p && room.back(p);
    });
    return ok || send(ws, { t: 'out', why: 'gone' });
  }
  if (!ws.code) return send(ws, { t: 'out', why: 'gone' });
  const { code, pid } = ws;
  const room = await change(code, r => { const p = r.get(pid); return p ? void r.act(p, m) : false; });
  if (!room) { await unlink(ws); send(ws, { t: 'out', why: 'gone' }); }
}

wss.on('connection', ws => {
  ws.id = randomBytes(6).toString('hex');
  ws.live = true;
  ws.on('pong', () => { ws.live = true; });
  ws.on('error', () => {});
  // дії одного гравця виконуються по черзі
  let queue = Promise.resolve(), waiting = 0;
  const next = fn => { queue = queue.then(fn).catch(log); };
  ws.on('close', () => next(() => detach(ws)));
  send(ws, { t: 'meta', ...META });
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return send(ws, { t: 'error', text: 'Зламане повідомлення' }); }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hi') return send(ws, { t: 'hi' });
    if (waiting >= 20) return;
    waiting++;
    next(async () => {
      try { await handle(ws, m); }
      catch (e) {
        if (e.constructor !== Error && !(e instanceof StoreError)) console.error(e);
        if (e instanceof StoreError && m.t === 'resume') return ws.close(1011); // сторінка сама спробує ще раз
        send(ws, { t: 'error', text: e.message });
      } finally { waiting--; }
    });
  });
});

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.live) { ws.terminate(); continue; } ws.live = false; ws.ping(); }
}, 25000).unref();

// Кажемо, що наші гравці на зв'язку, і помічаємо тих, чия копія сервера зникла разом із ними
setInterval(async () => {
  for (const [code, hub] of hubs) {
    if (!hub.socks.size || !hub.room) continue;
    try {
      const { live, rev } = await store.beat(code, [...hub.socks].map(member));
      if (rev > hub.rev || hub.room.missing(live).length || hub.room.hostLost()) await change(code, async room => {
        const now = (await store.beat(code, [])).live, gone = room.missing(now), lost = room.hostLost();
        gone.forEach(p => room.offline(p));
        if (lost) room.passHost();
        return gone.length > 0 || lost;
      });
    } catch (e) { log(e); }
  }
}, 10000).unref();

server.listen(PORT, () => {
  console.log(`Бункер: http://localhost:${PORT} (кімнати: ${store.name})`);
  for (const a of Object.values(os.networkInterfaces()).flat())
    if (a.family === 'IPv4' && !a.internal) console.log(`У твоїй мережі: http://${a.address}:${PORT}`);
});
