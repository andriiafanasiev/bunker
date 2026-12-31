import assert from 'node:assert/strict';
import { Room, SPECIALS } from './game.js';
import { THEMES, CATS, COMMON } from './content.js';

for (const [k, t] of Object.entries(THEMES)) {
  for (const f of ['name', 'about', 'paint', 'place', 'has', 'crisis', 'disaster', 'race', 'job', 'bag', 'fact']) assert(t[f]?.length, `${k}.${f}`);
  t.disaster.forEach(d => assert.equal(d.split('|').length, 2, d));
  t.race.forEach(r => assert.match(r, /\|\d+-\d+$/));
}
assert(COMMON.trait.length);

const rnd = a => a[Math.floor(Math.random() * a.length)];
const quiet = fn => { try { fn(); } catch (e) { if (e.constructor !== Error) throw e; } };
const played = new Set();

for (let g = 0; g < 1500; g++) {
  const n = 3 + g % 14, r = new Room('1');
  const ps = Array.from({ length: n }, (_, i) => { const p = r.join('Гравець ' + i); p.online = true; return p; });
  r.act(ps[0], { t: 'settings', s: { themes: Object.keys(THEMES).filter(() => Math.random() < .4).concat('anime'), mix: g % 2 === 0, rounds: 3 + g % 6, talk: 0 } });
  r.act(ps[0], { t: 'start' });
  assert.equal(r.spots, Math.floor(n / 2));
  let steps = 0;
  while (r.phase !== 'final') {
    assert(++steps < 3000, `зависло: ${r.phase}, раунд ${r.round}, ${n} гравців`);
    assert(r.round <= r.settings.rounds + 1, `зайві раунди: ${r.round}`);
    const host = r.get(r.hostId), p = rnd(r.players);
    if (Math.random() < .03) for (const v of r.players) for (const o of r.view(v).players) for (const c of Object.keys(CATS))
      if (o.id !== v.id && !r.get(o.id).open.includes(c)) assert.equal(o.cards[c], null, 'витік закритої картки');
    if (Math.random() < .05) quiet(() => { r.act(p, { t: 'special', to: rnd(r.players).id }); played.add(p.special); });
    else if (Math.random() < .003 && p !== host) r.act(p, { t: 'leave' });
    else if (r.phase === 'reveal') {
      const cur = r.get(r.order[r.turn]);
      if (cur !== host && Math.random() < .1) r.act(host, { t: 'endTurn', who: cur.id });
      else { if (!r.shown) r.act(cur, { t: 'reveal', cat: r.round === 1 && !cur.open.includes('bio') ? 'bio' : rnd(r.closed(cur)) }); if (r.phase === 'reveal' && r.shown && r.order[r.turn] === cur.id) r.act(cur, { t: 'endTurn' }); }
    } else if (r.phase === 'talk') { assert(r.round > 1 || r.votesLeft, 'зайва розмова в першому раунді'); r.act(host, { t: 'endTalk' }); }
    else if (r.phase === 'vote') {
      if (Math.random() < .02) r.act(host, { t: 'endVote' });
      else quiet(() => r.act(p, { t: 'vote', to: rnd(r.candidates()).id }));
    } else r.act(host, { t: 'next' });
  }
  assert(r.alive.length <= r.spots);
  r.act(r.get(r.hostId), { t: 'again' });
  assert.equal(r.phase, 'lobby');
}
assert.equal(played.size, Object.keys(SPECIALS).length, 'зіграно не всі спецкарти');
console.log('1500 ігор зіграно, помилок немає');

// Збереження й повернення посеред партії
{
  const r = new Room('2');
  const [a, b, c] = ['Аня', 'Боря', 'Віка'].map(n => Object.assign(r.join(n, 'dev-' + n), { online: true }));
  r.act(a, { t: 'start' });
  const r2 = Room.restore(JSON.parse(JSON.stringify(r)));
  r2.players.forEach(p => r2.offline(p));
  assert.equal(r2.phase, 'reveal');
  assert.deepEqual(r2.players[1].cards, b.cards);
  assert.equal(r2.join('Зовсім інше', 'dev-Боря').id, b.id, 'пристрій упізнано');
  assert.equal(r2.join('боря').id, b.id, 'нік упізнано');
  assert.throws(() => r2.join('Чужий', 'dev-x'), /Гра вже йде/);
  assert.throws(() => r.join('Аня', 'dev-x'), /зараз у грі/);
  assert(!JSON.stringify(r.view(a)).includes(b.device) && !JSON.stringify(r.view(a)).includes(b.token), 'витік токена');
  r.act(a, { t: 'kick', id: c.id });
  assert.throws(() => r.join('Віка', 'dev-Віка'), /прибрав/);
  console.log('Збереження й повернення працюють');
}
