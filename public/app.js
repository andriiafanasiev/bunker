'use strict';
const app = document.getElementById('app');
// Сховище може бути вимкнене (приватна вкладка, вбудований браузер), гра має працювати й тоді
const store = (area, mem = {}) => ({
  get(k) { try { return JSON.parse(window[area].getItem(k)); } catch { return mem[k] ?? null; } },
  set(k, v) { mem[k] = v; try { window[area].setItem(k, JSON.stringify(v)); } catch { /* лишаємо в пам'яті */ } },
});
const local = store('localStorage'), perTab = store('sessionStorage');
let device = local.get('bunker-device');
if (!device) { device = [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join(''); local.set('bunker-device', device); }
// Місця в кімнатах: { код: { token, name, at, left } }
const seats = () => local.get('bunker-seats') || {};
function setSeat(code, seat) {
  const all = seats();
  if (seat) all[code] = { ...all[code], ...seat, at: Date.now() }; else delete all[code];
  local.set('bunker-seats', Object.fromEntries(Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, 5)));
}
let tab = 'own', lastKey = '', lock;
let ws, meta, state, retry = 0, skew = 0, seen = null, busyDialog = null;
let picked = null;
const invite = (new URLSearchParams(location.search).get('r') || '').replace(/\D/g, '').slice(0, 5);
// Спершу місце цієї вкладки, потім місце цього телефона в тій самій кімнаті
let session = (() => {
  const t = perTab.get('bunker-tab');
  if (t && (!invite || invite === t.code)) return t;
  const all = seats(), code = invite || Object.keys(all).sort((a, b) => all[b].at - all[a].at)[0], seat = all[code];
  return seat && !seat.left ? { code, token: seat.token } : null;
})();

// Увесь текст іде через текстові вузли, тому імена гравців не можуть стати розміткою
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(9).filter(k => k != null && k !== false));
  return el;
}
const send = m => ws?.readyState === 1 ? ws.send(JSON.stringify(m)) : toast('Немає зв\'язку, підключаюсь');
const btn = (text, on, props = {}) => h('button', { type: 'button', onclick: on, ...props }, text);
const plural = (n, a, b, c) => n % 10 === 1 && n % 100 !== 11 ? a : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? b : c;

let toastTimer;
function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 3500);
}

function connect() {
  if (ws && ws.readyState < 2) return;
  const sock = ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
  sock.onopen = () => { retry = 0; if (session) send({ t: 'resume', ...session }); };
  sock.onclose = () => {
    if (sock !== ws) return;
    if (state) toast('Зв\'язок зник, підключаюсь знову');
    setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
  };
  sock.onmessage = e => { if (sock === ws) receive(JSON.parse(e.data)); };
}

function receive(m) {
  clearTimeout(probe);
  if (m.t === 'meta') { meta = m; if (!session && !state) home(); }
  if (m.t === 'joined') {
    session = { code: m.code, token: m.token };
    perTab.set('bunker-tab', session);
    setSeat(m.code, { token: m.token, left: false });
    history.replaceState(null, '', `/?r=${m.code}`);
  }
  if (m.t === 'out') {
    const code = session?.code;
    if (code) setSeat(code, m.why === 'left' ? { left: true } : null);
    session = state = seen = picked = null; lastKey = '';
    perTab.set('bunker-tab', null);
    history.replaceState(null, '', '/');
    busyDialog?.close();
    home();
    if (m.why !== 'left') toast(m.why === 'kick' ? 'Ведучий прибрав тебе з кімнати' : `Кімнати ${code ?? ''} вже немає`);
  }
  if (m.t === 'error') toast(m.text);
  if (m.t === 'state') { state = m.s; skew = m.s.now - Date.now(); render(); }
}

// Після сну телефона сокет часто вдає живого. Питаємо сервер і без відповіді підключаємось наново
let probe;
function wake() {
  if (document.hidden) return;
  if (ws?.readyState === 1) {
    ws.send('{"t":"hi"}');
    clearTimeout(probe);
    probe = setTimeout(() => { const old = ws; ws = null; old.close(); connect(); }, 2500);
  } else connect();
  if (state) keepAwake();
}
for (const ev of ['pageshow', 'online', 'focus']) addEventListener(ev, wake);
document.addEventListener('visibilitychange', wake);

// --- персонажі: виживальник у протигазі, колір і деталь на голові свої в кожного ---
const COLORS = ['#e2574c', '#3f8fd6', '#f0b429', '#4fae5b', '#9a63c9', '#ef8a3c', '#35b3a7', '#e67fb0', '#8c6a4f', '#7d8b99', '#b7cc3d', '#5b63c7', '#c43d6b', '#f2ece0', '#2f6b4a', '#5fc4e8'];
const HATS = [
  '<rect x="42" y="3" width="16" height="13" rx="3" fill="#2b3836"/><circle cx="50" cy="9" r="5" fill="#fff3b0"/>',
  '<path d="M66 16 74 2" stroke="#2b3836" stroke-width="4" stroke-linecap="round"/><circle cx="75" cy="3" r="4" fill="#c42a1c"/>',
  '<path d="M34 16 40 3l7 9 6-11 5 11 9-7 1 12Z" fill="#2b3836"/>',
  '<path d="M24 22C28 4 72 4 76 22Z" fill="#4a5956"/><rect x="18" y="19" width="64" height="6" rx="3" fill="#2b3836"/>',
];
function face(p, cls = 'face') {
  const c = COLORS[p.color % COLORS.length], el = h('span', { class: cls, 'aria-hidden': 'true' });
  el.innerHTML = `<svg viewBox="0 0 100 130"><path d="M30 104h16v20q0 5-5 5H27q-4 0-3-5Zm24 0h16l6 20q1 5-3 5H59q-5 0-5-5Z" fill="#2b3836"/>
<path d="M14 112V66q0-18 18-18h36q18 0 18 18v46q0 5-5 5H19q-5 0-5-5Z" fill="${c}"/><path d="M66 48h2q18 0 18 18v46q0 5-5 5H66Z" fill="#15201f" opacity=".2"/>
<path d="M18 46C18 22 32 12 50 12s32 10 32 34-14 38-32 38-32-14-32-38Z" fill="${c}"/><path d="M62 14c13 5 20 15 20 32 0 24-14 38-32 38 12-14 18-46 12-70Z" fill="#15201f" opacity=".2"/>
<path d="M24 48c0-14 10-20 26-20s26 6 26 20-8 30-26 30-26-16-26-30Z" fill="#26312f"/>
<circle cx="38" cy="46" r="11" fill="#9adbe0"/><circle cx="62" cy="46" r="11" fill="#9adbe0"/><path d="M31 44a8 8 0 0 1 7-6M55 44a8 8 0 0 1 7-6" stroke="#fff" stroke-width="3" fill="none" stroke-linecap="round"/>
<circle cx="50" cy="69" r="12" fill="#55645f"/><circle cx="50" cy="69" r="7" fill="#15201f"/>${HATS[p.color % HATS.length]}</svg>`;
  return el;
}

// --- вхід ---
const DOOR = `<svg class="door" viewBox="0 0 540 660" aria-hidden="true">
<defs><linearGradient id="st" x2="1" y2="1"><stop stop-color="#aebcb8"/><stop offset="1" stop-color="#71827e"/></linearGradient></defs>
<rect x="30" y="20" width="480" height="620" rx="34" fill="#15201f"/>
<rect x="44" y="34" width="452" height="592" rx="26" fill="#4a5956"/>
<path d="M82 60H440a26 26 0 0 1 26 26V574a26 26 0 0 1-26 26H82a26 26 0 0 1-26-26V86a26 26 0 0 1 26-26Z" fill="url(#st)"/>
<path d="M466 86V574a26 26 0 0 1-26 26H82a26 26 0 0 1-24-16C300 580 430 470 440 60a26 26 0 0 1 26 26Z" fill="#15201f" opacity=".13"/>
<path d="M58 86a24 24 0 0 1 24-24H440" fill="none" stroke="#dfe8e5" stroke-width="5"/>
<g fill="#4a5956"><rect x="84" y="150" width="356" height="16" rx="4"/><rect x="84" y="494" width="356" height="16" rx="4"/></g>
<g fill="#d7e0dd"><rect x="84" y="150" width="356" height="5" rx="2"/><rect x="84" y="494" width="356" height="5" rx="2"/></g>
<g fill="#2b3836"><rect x="452" y="130" width="52" height="70" rx="8"/><rect x="452" y="460" width="52" height="70" rx="8"/></g>
<g fill="#7f908c"><rect x="458" y="134" width="40" height="12" rx="5"/><rect x="458" y="464" width="40" height="12" rx="5"/></g>
<g fill="#55645f">${[[82, 86], [262, 86], [440, 86], [82, 574], [262, 574], [440, 574], [82, 330], [440, 330]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="9"/><circle cx="${x - 2}" cy="${y - 2}" r="4" fill="#cbd6d2"/>`).join('')}</g>
<circle cx="276" cy="348" r="124" fill="#15201f" opacity=".25"/>
<g class="wheel"><g stroke="#8f1c12" stroke-width="24" stroke-linecap="round">${[0, 60, 120].map(a => `<path d="M262 220V440" transform="rotate(${a} 262 330)"/>`).join('')}</g>
<circle cx="262" cy="330" r="114" fill="none" stroke="#8f1c12" stroke-width="30"/><circle cx="262" cy="327" r="114" fill="none" stroke="#c42a1c" stroke-width="22"/>
<path d="M162 282a112 112 0 0 1 74-64" fill="none" stroke="#f08a7e" stroke-width="7" stroke-linecap="round"/>
<circle cx="262" cy="330" r="34" fill="#c42a1c"/><circle cx="262" cy="330" r="15" fill="#2b3836"/></g></svg>`;

function home() {
  document.documentElement.style.removeProperty('--paint');
  const name = h('input', { id: 'name', type: 'text', maxlength: 20, autocomplete: 'nickname', value: local.get('bunker-name2') || '' });
  const code = h('input', { id: 'code', type: 'text', inputmode: 'numeric', maxlength: 5, autocomplete: 'off', value: invite });
  const go = m => {
    if (!name.value.trim()) { toast('Впиши ім\'я'); return name.focus(); }
    if (m.t === 'join' && !/^\d{5}$/.test(m.code)) { toast('У коді п\'ять цифр'); return code.focus(); }
    local.set('bunker-name2', name.value.trim());
    send({ ...m, name: name.value, device });
  };
  const old = Object.entries(seats()).sort((a, b) => b[1].at - a[1].at)[0];
  const art = h('div'); art.innerHTML = DOOR;
  app.replaceChildren(h('div', { class: 'wall home' }, art,
    h('section', { class: 'plate' },
      h('h1', null, 'Бункер'),
      h('p', null, 'Місць вистачить не всім. Відкривай картки, доводь, що ти корисний, і голосуй, хто лишиться зовні.'),
      h('form', { onsubmit: e => { e.preventDefault(); go({ t: 'join', code: code.value.trim() }); } },
        h('div', null, h('label', { for: 'name' }, 'Твоє ім\'я'), name),
        h('div', null, h('label', { for: 'code' }, 'Код кімнати'), h('div', { class: 'row' }, code, h('button', { class: 'main' }, 'Зайти'))),
        old ? btn(`Повернутись у кімнату ${old[0]}`, () => { session = { code: old[0], token: old[1].token }; send({ t: 'resume', ...session }); }, { class: 'main', id: 'back' })
          : h('p', { class: 'dim' }, 'Вилетів із гри? Введи той самий код і те саме ім\'я.'),
        h('hr'),
        btn('Створити нову кімнату', () => go({ t: 'create' }))))));
}

// --- спільне ---
const me = () => state.players.find(p => p.id === state.me);
const isHost = () => state.hostId === state.me;
const byId = id => state.players.find(p => p.id === id);

function ask(title, text, options) {
  const d = h('dialog', null, h('h2', null, title), h('p', null, text),
    h('div', { class: 'btns' }, options.map(([label, fn, cls]) => btn(label, () => { d.close(); fn(); }, { class: cls })), btn('Скасувати', () => d.close(), { class: 'plain' })));
  d.addEventListener('close', () => { d.remove(); if (busyDialog === d) busyDialog = null; });
  busyDialog?.close();
  document.body.append(d); busyDialog = d; d.showModal();
}
const leave = () => ask('Вийти з гри?', state.phase === 'lobby' ? 'Зайти знову можна за тим самим кодом.' : 'Твоє місце в бункері пропаде. Повернутись можна буде тільки глядачем.', [['Вийти', () => send({ t: 'leave' }), 'main']]);

async function share() {
  const url = `${location.origin}/?r=${state.code}`;
  if (navigator.share && matchMedia('(pointer: coarse)').matches) return navigator.share({ title: 'Бункер', text: `Код кімнати ${state.code}`, url }).catch(() => {});
  try { await navigator.clipboard.writeText(url); toast('Посилання скопійовано'); }
  catch { ask('Посилання на кімнату', url, []); }
}

function render() {
  const theme = meta.themes.find(t => t.id === state.world?.theme);
  if (theme) document.documentElement.style.setProperty('--paint', theme.paint); else document.documentElement.style.removeProperty('--paint');
  const focus = document.activeElement?.id, logTop = document.querySelector('.log ul')?.scrollTop;
  autoTab();
  if (state.phase !== 'vote') picked = null;
  app.replaceChildren(state.phase === 'lobby' ? lobby() : state.phase === 'vote' ? meeting() : state.phase === 'result' ? result() : game());
  document.documentElement.style.setProperty('--dock', `${document.querySelector('.dock')?.offsetHeight ?? 0}px`);
  keepAwake();
  if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
  if (logTop) document.querySelector('.log ul').scrollTop = logTop;
  seen = Object.fromEntries(state.players.map(p => [p.id, [...p.open]]));
  tick();
}

// На телефоні гра сама перемикає вкладку, коли змінюється ситуація
function autoTab() {
  const my = state.current === state.me, key = [state.phase, state.round, my].join();
  if (key === lastKey) return;
  lastKey = key;
  if (state.phase === 'lobby') { tab = 'own'; return; }
  const next = state.phase === 'final' ? 'world' : my || (state.phase === 'reveal' && state.round === 1) ? 'own' : state.phase === 'reveal' ? tab : 'files';
  if (next !== tab) { tab = next; if (innerWidth <= 860) scrollTo(0, 0); }
  if (my || (state.phase === 'vote' && state.voters.includes(state.me))) { if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(120); }
}
function openTab(id) { tab = id; render(); scrollTo(0, 0); }

async function keepAwake() {
  if (lock && !lock.released || document.hidden || !navigator.wakeLock) return;
  try { lock = await navigator.wakeLock.request('screen'); } catch { /* браузер відмовив, не критично */ }
}

// --- лобі ---
function lobby() {
  const s = state.settings, host = isHost(), n = state.players.length;
  const set = v => { Object.assign(s, v); send({ t: 'settings', s: v }); };
  const sel = (id, label, val, opts) => h('label', { for: id }, label,
    h('select', { id, disabled: !host, onchange: e => set({ [id]: Number(e.target.value) }) }, opts.map(([v, t]) => h('option', { value: v, selected: v === val }, t))));
  const begin = () => {
    const off = state.players.filter(p => !p.online);
    if (!off.length) return send({ t: 'start' });
    const opts = [['Почекати їх', () => {}, 'main'], ['Роздати картки й їм', () => send({ t: 'start' })]];
    if (n - off.length >= 3) opts.push(['Почати без них', () => { off.forEach(p => send({ t: 'kick', id: p.id })); send({ t: 'start' }); }]);
    ask('Не всі в мережі', `Зараз відключені: ${off.map(p => p.name).join(', ')}.`, opts);
  };
  return h('div', { class: 'wall lobby' },
    h('div', { class: 'top' }, h('b', null, 'Бункер'), h('span', { class: 'grow' }), btn('Вийти', leave, { class: 'plain' })),
    h('div', { class: 'cols' },
      h('section', { class: 'panel' },
        h('p', null, 'Код кімнати'), h('div', { class: 'bigcode' }, state.code),
        btn('Покликати друзів', share, { id: 'share' }),
        h('ul', { class: 'people' }, state.players.map(p => h('li', null,
          face(p), h('span', { class: 'who' }, p.name, ' ', h('small', null, p.id === state.hostId ? 'ведучий' : p.online ? '' : 'не в мережі')),
          host && p.id !== state.me && btn('Прибрати', () => send({ t: 'kick', id: p.id }), { class: 'plain' }))))),
      h('section', { class: 'panel' },
        h('h2', null, host ? 'Які теми можуть випасти' : 'Теми, які можуть випасти'),
        h('div', { class: 'themes' }, meta.themes.map(t => {
          const on = s.themes.includes(t.id);
          return h('button', { type: 'button', id: 'th-' + t.id, style: `--c:${t.paint}`, 'aria-pressed': String(on), disabled: !host,
            onclick: () => set({ themes: s.themes.includes(t.id) ? s.themes.filter(x => x !== t.id) : [...s.themes, t.id] }) }, h('strong', null, t.name), h('span', null, t.about));
        })),
        h('div', { class: 'opts' },
          h('label', { for: 'mix' }, 'Якщо тем кілька', h('select', { id: 'mix', disabled: !host, onchange: e => set({ mix: e.target.value === '1' }) },
            h('option', { value: 0, selected: !s.mix }, 'Одна на всіх'), h('option', { value: 1, selected: s.mix }, 'Мікс усіх'))),
          sel('spots', 'Місць у бункері', s.spots, [[0, 'Половина'], ...Array.from({ length: 15 }, (_, i) => [i + 1, String(i + 1)])]),
          sel('rounds', 'Раундів', s.rounds, [3, 4, 5, 6, 7, 8].map(x => [x, String(x)])),
          sel('talk', 'Обговорення', s.talk, [[60, '1 хвилина'], [120, '2 хвилини'], [180, '3 хвилини'], [300, '5 хвилин'], [600, '10 хвилин'], [0, 'Без таймера']])),
        host ? btn(n < 3 ? `Чекаємо ще ${3 - n} ${plural(3 - n, 'гравця', 'гравців', 'гравців')}` : 'Роздати картки', begin, { class: 'main', id: 'start', disabled: n < 3 })
          : h('p', { class: 'dim' }, 'Ведучий налаштовує гру. Картки прийдуть, коли він натисне старт.'))));
}

// --- гра ---
function game() {
  const w = state.world, mine = me(), final = state.phase === 'final';
  const free = state.players.filter(p => p.alive).length;
  return h('div', { class: 'wall game', 'data-tab': tab },
    h('div', { class: 'top' }, h('b', null, h('span', { class: 'word' }, 'Бункер '), state.code),
      h('span', null, final ? 'Фінал' : `Раунд ${state.round} із ${state.settings.rounds}`),
      h('span', null, `Живих ${free}, місць ${state.spots}`),
      h('span', { class: 'grow' }), btn('Вийти', leave, { class: 'plain' })),
    h('div', { class: 'wrap' },
      h('section', { class: 'story' },
        h('div', null, h('h1', null, w.title), h('p', null, w.text)),
        h('ul', null, h('li', null, h('strong', null, w.place), `, ${w.area} м²`), h('li', null, `Сидіти там ${w.time}. ${w.food}.`), h('li', null, `Усередині є: ${w.has.map(x => x[0].toLowerCase() + x.slice(1)).join('; ')}.`))),
      h('div', { class: 'dock' }, stage(mine),
        h('nav', { class: 'tabs', 'aria-label': 'Розділи гри' }, [['own', 'Моя справа'], ['files', 'Гравці'], ['world', 'Бункер']].map(([id, t]) =>
          btn(t, () => openTab(id), { id: 'tab-' + id, 'aria-current': tab === id && 'page' })))),
      final && h('section', { class: 'panel crises' }, h('h2', null, 'Що сталося в бункері'),
        h('ul', null, state.crises.map(c => h('li', null, c))),
        h('div', { class: 'btns' }, h('strong', null, 'Група впорається?'),
          btn(`Так, виживуть: ${state.verdict.yes}`, () => send({ t: 'verdict', yes: true }), { id: 'v1', class: state.verdict.mine === true && 'on' }),
          btn(`Ні, загинуть: ${state.verdict.no}`, () => send({ t: 'verdict', yes: false }), { id: 'v0', class: state.verdict.mine === false && 'on' }))),
      h('div', { class: 'board' },
        h('div', { class: 'own' }, file(mine, true), specialCard(mine)),
        h('div', { class: 'rest' },
          h('div', { class: 'files' }, state.players.filter(p => p.id !== state.me).map(p => file(p, false))),
          h('section', { class: 'panel log' }, h('h2', null, 'Журнал'), h('ul', { tabindex: 0, 'aria-label': 'Журнал подій' }, [...state.log].reverse().map(x => h('li', null, x.text))))))));
}

function stage(mine) {
  const host = isHost(), cur = byId(state.current), my = state.current === state.me;
  let title, text, btns = [], hot = false;
  if (state.phase === 'reveal' && my) {
    hot = true;
    title = state.shown ? 'Розкажи про себе' : 'Твій хід';
    text = state.shown ? 'Поясни групі, чому ця картка корисна. Потім передай хід.'
      : state.round === 1 && !mine.open.includes('bio') ? 'Перший раунд: усі відкривають стать і вік.' : 'Відкрий одну картку у своїй справі.';
    if (state.shown) btns = [btn('Передати хід', () => send({ t: 'endTurn' }), { id: 'end' })];
    else if (state.round === 1 && !mine.open.includes('bio')) btns = [btn('Відкрити стать і вік', () => send({ t: 'reveal', cat: 'bio' }), { id: 'rv' })];
  } else if (state.phase === 'reveal') {
    title = `Хід: ${cur.name}`;
    text = state.shown ? 'Картку відкрито, слухаємо.' : cur.online ? 'Обирає, яку картку відкрити.' : 'Гравець не в мережі.';
    if (host) btns = [btn('Пропустити', () => send({ t: 'endTurn', who: cur.id }), { id: 'skip' })];
  } else if (state.phase === 'talk') {
    title = 'Обговорення';
    text = state.votesLeft ? `Далі голосування. Зовні лишиться ${state.votesLeft} ${plural(state.votesLeft, 'гравець', 'гравці', 'гравців')}.` : 'У цьому раунді нікого не виганяють.';
    if (host) btns = [state.endsAt ? btn('+1 хвилина', () => send({ t: 'moreTime' }), { id: 'more' }) : null, btn(state.votesLeft ? 'До голосування' : 'Наступний раунд', () => send({ t: 'endTalk' }), { id: 'endtalk' })];
  } else {
    title = mine.alive ? 'Ти в бункері' : 'Ти лишаєшся зовні';
    text = `Усередині: ${state.players.filter(p => p.alive).map(p => p.name).join(', ')}.`;
    if (host) btns = [btn('Зіграти ще раз', () => send({ t: 'again' }), { class: 'main', id: 'again' })];
  }
  return h('section', { class: 'stage' + (hot ? ' mine' : '') },
    h('div', { class: 'say', 'aria-live': 'polite' }, h('h2', null, title), h('p', null, text)),
    state.endsAt ? h('div', { class: 'clock', id: 'clock' }) : null,
    btns.length ? h('div', { class: 'btns' }, btns) : null);
}

// --- голосування: спільний екран, плитка на кожного ---
const ballots = (votes, id) => votes.filter(v => v.to === id).map(v => h('span', { class: 'ballot', style: `--i:${votes.indexOf(v)}`, title: byId(v.from).name }, face(byId(v.from)), v.x2 && h('b', null, '×2')));
const order = () => [...state.players].sort((a, b) => b.alive - a.alive);

function meeting() {
  const mine = me(), can = state.voters.includes(state.me), left = state.voters.filter(id => !byId(id).voted);
  const pickIt = id => { picked = picked === id ? null : id; render(); document.getElementById('t-' + id)?.scrollIntoView({ block: 'nearest' }); };
  const text = !mine.alive ? 'Ти вже зовні, тільки спостерігаєш.' : !can ? 'Цього разу ти не голосуєш.' : state.myVote ? `Твій голос проти: ${byId(state.myVote).name}. Можна змінити.` : 'Торкнись гравця, щоб глянути його справу й проголосувати.';
  return h('div', { class: 'meet' }, h('div', { class: 'monitor' },
    h('header', null, h('div', null, h('h1', null, state.tied ? 'Нічия. Ще раз!' : 'Хто лишиться зовні?'), h('p', { 'aria-live': 'polite' }, text)), h('div', { class: 'clock', id: 'clock' })),
    h('div', { class: 'tiles' }, order().map(p => {
      const ok = can && p.id !== state.me && state.candidates.includes(p.id), on = picked === p.id;
      const note = !p.alive ? 'зовні' : p.id === state.me ? 'це ти' : p.immune ? 'недоторканний' : state.tied && !state.candidates.includes(p.id) ? 'у безпеці' : p.mute ? 'без голосу' : p.cards.job && p.open.includes('job') ? p.cards.job : 'професія закрита';
      return h('article', { class: ['tile', !p.alive && 'dead', on && 'on', state.myVote === p.id && 'chosen', p.alive && !state.candidates.includes(p.id) && 'safe'].filter(Boolean).join(' ') },
        h('button', { type: 'button', class: 'pick', id: 't-' + p.id, 'aria-expanded': String(on), onclick: () => pickIt(p.id) },
          face(p), h('span', { class: 'who' }, h('strong', null, p.name), h('small', null, note)),
          p.voted && h('span', { class: 'voted' }, 'Голос є')),
        state.tied && h('div', { class: 'ballots' }, ballots(state.tieVotes, p.id)),
        on && h('div', { class: 'peek' },
          h('ul', null, Object.entries(meta.cats).filter(([c]) => p.open.includes(c)).map(([c, label]) => h('li', null, h('span', null, label), h('b', null, p.cards[c])))),
          h('div', { class: 'btns' }, ok && btn('Голосувати проти', () => { picked = null; send({ t: 'vote', to: p.id }); }, { class: 'main', id: 'do-' + p.id }), btn('Закрити', () => pickIt(p.id)))));
    })),
    h('footer', null, h('p', null, left.length ? `Чекаємо: ${left.map(id => byId(id).name).join(', ')}` : 'Усі проголосували'),
      isHost() && btn('Закрити голосування', () => ask('Закрити голосування?', `Ще не проголосували: ${left.length}. Рахуємо тільки ті голоси, що є.`, [['Закрити', () => send({ t: 'endVote' }), 'main']]), { class: 'plain' }))));
}

// Спершу голоси по одному, потім сцена біля дверей. Час рахуємо від сервера, тому в усіх синхронно
function result() {
  const r = state.result, out = byId(r.out), more = state.players.filter(p => p.alive).length - state.spots;
  const count = r.votes.reduce((n, v) => n + (v.to === r.out ? v.x2 ? 2 : 1 : 0), 0);
  const el = Math.max(0, (Date.now() + skew - r.at) / 1000);
  return h('div', { class: 'meet', style: `--el:${el}s;--n:${r.votes.length}` },
    h('div', { class: 'monitor' }, h('header', null, h('div', null, h('h1', null, 'Рахуємо голоси'))),
      h('div', { class: 'tiles' }, order().filter(p => p.alive || p.id === r.out).map(p => h('article', { class: 'tile' }, h('div', { class: 'pick' }, face(p), h('span', { class: 'who' }, h('strong', null, p.name))), h('div', { class: 'ballots' }, ballots(r.votes, p.id)))))),
    h('section', { class: 'eject' },
      h('div', { class: 'sky', 'aria-hidden': 'true' }, h('i', { class: 'sun' }), h('i', { class: 'ruins far' }), h('i', { class: 'ruins' }), h('i', { class: 'ground' }), h('i', { class: 'gate' }, h('i', { class: 'leaf' })), face(out, 'face fly')),
      h('div', { class: 'words', 'aria-live': 'polite' }, h('h1', null, `${out.name} лишається зовні`),
        h('p', null, r.votes.length ? `${r.lot ? 'Вирішив жереб. ' : ''}Проти: ${count} ${plural(count, 'голос', 'голоси', 'голосів')}.` : 'Ніхто не проголосував, вирішив жереб.'),
        h('p', null, more > 0 ? `Зайвих у бункері ще ${more}.` : 'Місць вистачає всім, хто лишився.'),
        isHost() ? btn('Далі', () => send({ t: 'next' }), { class: 'main', id: 'next' }) : h('p', { class: 'soft' }, 'Гра піде далі сама.'))));
}

function file(p, own) {
  const canOpen = own && state.current === p.id && !state.shown;
  const bioFirst = state.round === 1 && !p.open.includes('bio');
  const note = p.left ? 'поза грою' : !p.online ? 'не в мережі' : p.immune ? 'недоторканний' : p.mute ? 'без голосу' : state.phase === 'vote' && p.voted ? 'є голос' : p.id === state.hostId ? 'ведучий' : '';
  return h('article', { class: 'file' + (p.alive ? '' : ' out') + (state.current === p.id ? ' now' : '') },
    h('header', null, face(p), h('h3', null, own ? `${p.name} (ти)` : p.name), h('small', null, note)),
    h('dl', null, Object.entries(meta.cats).map(([c, label], i) => {
      const open = p.open.includes(c), fresh = open && seen?.[p.id] && !seen[p.id].includes(c);
      return h('div', { class: !open && (own ? 'secret' : 'closed') }, h('dt', null, label), h('dd', { class: fresh && 'fresh' },
        p.cards[c] ?? h('span', { class: 'cover', role: 'img', 'aria-label': 'закрито', style: `--w:${55 + (i * 37 + p.name.length * 13) % 45}%` }),
        canOpen && !open && (!bioFirst || c === 'bio') && btn('Відкрити', () => send({ t: 'reveal', cat: c }), { id: 'open-' + c, 'aria-label': `Відкрити: ${label}` })));
    })),
    !own && p.open.length < Object.keys(meta.cats).length && h('div', { class: 'left', role: 'img', 'aria-label': `Закритих карток: ${Object.keys(meta.cats).length - p.open.length}` },
      Object.keys(meta.cats).filter(c => !p.open.includes(c)).map(() => h('i'))),
    own && p.open.length < Object.keys(meta.cats).length && h('p', { class: 'dim hint' }, 'Сірі рядки бачиш тільки ти.'),
    !p.alive && h('div', { class: 'stamp' }, 'Зовні'));
}

function specialCard(p) {
  const s = state.special;
  if (!s) return null;
  const can = p.alive && !s.used && ['reveal', 'talk'].includes(state.phase);
  const play = () => s.target
    ? ask(s.name, s.text, state.players.filter(x => x.alive && x.id !== p.id).map(x => [x.name, () => send({ t: 'special', to: x.id })]))
    : ask(s.name, s.text, [['Зіграти', () => send({ t: 'special' }), 'main']]);
  return h('section', { class: 'special' + (s.used ? ' used' : '') }, h('h3', null, s.name), h('p', null, s.text),
    s.used ? h('p', null, 'Уже зіграно.') : btn('Зіграти спецкарту', play, { id: 'sp', disabled: !can }));
}

function tick() {
  const c = document.getElementById('clock');
  if (!c || !state?.endsAt) return;
  const s = Math.max(0, Math.ceil((state.endsAt - Date.now() - skew) / 1000));
  c.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  c.classList.toggle('low', s <= 10);
}
setInterval(tick, 500);

connect();
