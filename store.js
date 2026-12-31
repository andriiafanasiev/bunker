// Де лежать кімнати. З адресою Redis їх бачать усі копії сервера, без неї вони в пам'яті та файлі.
// Кожен запис має номер версії: якщо кімнату встиг змінити хтось інший, set повертає false.
import Redis from 'ioredis';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const LIVE_MS = 40000; // скільки з'єднання вважається живим без оновлення
const MAX_ROOMS = 500;
export class StoreError extends Error {}

const pidOf = member => member.split(':')[0];
const split = raw => { const i = raw.indexOf('|'); return { rev: Number(raw.slice(0, i)), json: raw.slice(i + 1) }; };

export function redisUrl(env = process.env) {
  return [env.REDIS_URL, env.KV_URL, ...Object.values(env)].find(v => /^rediss?:\/\//.test(v ?? ''));
}

function redisStore(url, on) {
  const opts = { maxRetriesPerRequest: 3, connectTimeout: 5000, commandTimeout: 5000 };
  const db = new Redis(url, opts), sub = new Redis(url, opts);
  for (const c of [db, sub]) c.on('error', e => console.error('Redis:', e.message));
  db.defineCommand('swapRoom', { numberOfKeys: 1, lua: `
    local v = redis.call('GET', KEYS[1])
    if not v or string.match(v, '^%d+') ~= ARGV[1] then return 0 end
    redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
    redis.call('PUBLISH', ARGV[4], 's' .. ARGV[2])
    return 1` });
  const room = c => `bunker:room:${c}`, here = c => `bunker:on:${c}`, chan = c => `bunker:ch:${c}`;
  sub.on('message', (ch, msg) => {
    const code = ch.slice(chan('').length), body = msg.slice(1);
    if (msg[0] === 's') { const { rev, json } = split(body); on.state(code, rev, json); }
    else on[msg[0] === 'p' ? 'probe' : 'pong'](code, body);
  });
  const run = async p => {
    try { return await p; } catch (e) { console.error('Redis:', e.message); throw new StoreError('База не відповідає, спробуй ще раз'); }
  };
  const all = async pipe => (await run(pipe.exec())).map(([err, v]) => { if (err) { console.error('Redis:', err.message); throw new StoreError('База не відповідає, спробуй ще раз'); } return v; });
  return {
    name: 'Redis',
    async get(code) { const v = await run(db.get(room(code))); return v ? split(v) : null; },
    async create(code, json, ttl) { return await run(db.set(room(code), `1|${json}`, 'EX', ttl, 'NX')) === 'OK'; },
    async set(code, rev, json, ttl) { return await run(db.swapRoom(room(code), String(rev), `${rev + 1}|${json}`, ttl, chan(code))) === 1; },
    async beat(code, members) {
      const now = Date.now(), k = here(code), p = db.pipeline();
      if (members.length) p.zadd(k, ...members.flatMap(m => [now, m])).expire(k, 120);
      const r = await all(p.zremrangebyscore(k, 0, now - LIVE_MS).zrange(k, 0, -1).getrange(room(code), 0, 15));
      return { live: new Set(r.at(-2).map(pidOf)), rev: parseInt(r.at(-1), 10) || 0 };
    },
    drop: (code, member) => run(db.zrem(here(code), member)),
    watch: code => run(sub.subscribe(chan(code))),
    unwatch: code => run(sub.unsubscribe(chan(code))),
    probe: (code, pid) => run(db.publish(chan(code), `p${pid}`)),
    pong: (code, pid) => run(db.publish(chan(code), `a${pid}`)),
  };
}

function memoryStore(on) {
  const rooms = new Map(), conns = new Map();
  const dir = process.env.DATA_DIR || fileURLToPath(new URL('./.data', import.meta.url)), file = `${dir}/rooms.json`;
  const write = () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${file}.tmp`, `[${[...rooms.values()].map(r => r.json).join()}]`, { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  let timer = null;
  const save = () => { timer ??= setTimeout(() => { timer = null; try { write(); } catch (e) { console.error('Не вдалося зберегти кімнати:', e.message); } }, 1000); };
  try { for (const d of JSON.parse(readFileSync(file, 'utf8'))) rooms.set(d.code, { rev: 1, json: JSON.stringify(d), until: Date.now() + 1800e3 }); }
  catch (e) { if (e.code !== 'ENOENT') console.error('Не вдалося прочитати кімнати:', e.message); }
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { write(); } catch { /* диск недоступний */ } process.exit(0); });
  setInterval(() => { for (const [c, r] of rooms) if (r.until < Date.now()) { rooms.delete(c); conns.delete(c); save(); } }, 60000).unref();
  const put = (code, rev, json, ttl) => { rooms.set(code, { rev, json, until: Date.now() + ttl * 1000 }); save(); on.state(code, rev, json); };
  return {
    name: 'пам\'ять',
    async get(code) { return rooms.get(code) ?? null; },
    async create(code, json, ttl) {
      if (rooms.size >= MAX_ROOMS) throw new StoreError('Забагато кімнат, спробуй пізніше');
      if (rooms.has(code)) return false;
      put(code, 1, json, ttl); return true;
    },
    async set(code, rev, json, ttl) { if (rooms.get(code)?.rev !== rev) return false; put(code, rev + 1, json, ttl); return true; },
    async beat(code, members) {
      const all = conns.get(code) ?? new Map(), now = Date.now();
      members.forEach(m => all.set(m, now));
      for (const [m, t] of all) if (t < now - LIVE_MS) all.delete(m);
      conns.set(code, all);
      return { live: new Set([...all.keys()].map(pidOf)), rev: rooms.get(code)?.rev ?? 0 };
    },
    async drop(code, member) { conns.get(code)?.delete(member); },
    async watch() {}, async unwatch() {},
    async probe(code, pid) { on.probe(code, pid); },
    async pong(code, pid) { on.pong(code, pid); },
  };
}

export function openStore(on) {
  const url = redisUrl();
  if (!url && process.env.VERCEL) console.error('Немає адреси Redis: кімнати не спільні між копіями сервера, гравців розкидатиме');
  return url ? redisStore(url, on) : memoryStore(on);
}
