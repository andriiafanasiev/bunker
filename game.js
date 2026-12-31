import { randomInt, randomBytes } from 'node:crypto';
import { THEMES, COMMON, CATS } from './content.js';

export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 16;
const RESULT_SEC = 25;
const VOTE_SEC = 90;
const HOST_WAIT_MS = 30000;

const pick = a => a[randomInt(a.length)];
const between = (a, b) => a + randomInt(b - a + 1);
const shuffle = a => {
  for (let i = a.length - 1; i > 0; i--) { const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};
const years = n => {
  const d = n % 10, h = n % 100;
  if (d === 1 && h !== 11) return `${n} рік`;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return `${n} роки`;
  return `${n} років`;
};
const cleanName = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 20);
const fail = msg => { throw new Error(msg); };

export const SPECIALS = {
  heal: { name: 'Диво-пігулка', text: 'Твоє здоров\'я стає ідеальним.' },
  swapHealth: { name: 'Переливання', text: 'Обміняйся здоров\'ям з іншим гравцем.', target: true },
  swapBag: { name: 'Не та валіза', text: 'Обміняйся багажем з іншим гравцем.', target: true },
  swapJob: { name: 'Чужий диплом', text: 'Обміняйся професією з іншим гравцем.', target: true },
  steal: { name: 'Кишенькова крадіжка', text: 'Забери чужий багаж собі. Жертва лишається ні з чим.', target: true },
  rerollJob: { name: 'Запис у трудовій', text: 'Гравець на вибір отримує нову випадкову професію.', target: true },
  rerollHealth: { name: 'Повторний аналіз', text: 'Гравець на вибір отримує новий випадковий діагноз.', target: true },
  rerollRace: { name: 'Помилка в документах', text: 'Твоя раса змінюється на випадкову.' },
  search: { name: 'Обшук', text: 'Відкрий одну випадкову закриту картку гравця.', target: true },
  immune: { name: 'Недоторканність', text: 'До кінця раунду проти тебе не можна голосувати.' },
  mute: { name: 'Кляп', text: 'Гравець пропускає наступне голосування.', target: true },
  double: { name: 'Два бюлетені', text: 'Твій наступний голос рахується за два.' },
  mixBags: { name: 'Переплутали речі', text: 'Багаж усіх живих гравців перемішується.' },
  mixPhobias: { name: 'Групова терапія', text: 'Фобії всіх живих гравців перемішуються.' },
  bed: { name: 'Розкладачка', text: 'У бункері стає на одне місце більше.' },
};

export class Room {
  constructor(code) {
    this.code = code;
    this.players = [];
    this.hostId = null;
    this.ownerId = null; // хто створив кімнату: повернувшись, знову стає ведучим
    this.settings = { themes: ['classic'], mix: false, spots: 0, rounds: 5, talk: 180 };
    this.kicked = [];
    this.reset();
  }

  reset() {
    Object.assign(this, { phase: 'lobby', round: 0, order: [], turn: 0, shown: false, endsAt: 0, world: null,
      spots: 0, ballots: {}, tied: null, tieVotes: [], votesLeft: 0, result: null, verdict: {}, log: [], used: {} });
  }

  // --- гравці ---
  join(name, device = '') {
    device = typeof device === 'string' ? device.slice(0, 64) : '';
    name = cleanName(name);
    if (!name) fail('Впиши ім\'я');
    const same = this.byName(name);
    if (same) { // вилетів і повертається за ніком
      if (same.kicked) fail('Ведучий прибрав цього гравця з партії');
      if (same.online && !(device && same.device === device)) fail('Гравець із таким ім\'ям зараз у грі');
      if (device) same.device = device;
      return this.back(same);
    }
    // той самий телефон, але ім'я вписали інше
    const mine = device && this.players.find(p => p.device === device && !p.online && !p.kicked);
    if (mine) {
      if (this.phase === 'lobby') mine.name = name;
      return this.back(mine);
    }
    if (this.phase !== 'lobby') fail('Гра вже йде. Дочекайся наступної');
    if (this.players.length >= MAX_PLAYERS) fail(`Кімната повна, максимум ${MAX_PLAYERS}`);
    const p = { id: randomBytes(4).toString('hex'), token: randomBytes(16).toString('hex'), device, name, online: false, alive: true, left: false, cards: {}, open: [] };
    this.players.push(p);
    this.hostId ??= p.id;
    this.ownerId ??= p.id;
    return p;
  }

  // Хто вийшов сам, повертається глядачем: місце в бункері вже втрачено
  back(p) { p.left = false; return p; }
  byName(name) { name = cleanName(name).toLowerCase(); return this.players.find(p => p.name.toLowerCase() === name); }
  get(id) { return this.players.find(p => p.id === id); }
  get alive() { return this.players.filter(p => p.alive); }
  say(text) { this.log.push({ round: this.round, text }); if (this.log.length > 80) this.log.shift(); }

  remove(p) {
    if (this.ownerId === p.id) this.ownerId = null;
    this.offline(p);
    if (this.phase === 'lobby') this.players = this.players.filter(x => x !== p);
    else {
      const wasCurrent = this.phase === 'reveal' && this.order[this.turn] === p.id;
      const wasAlive = p.alive;
      p.left = true; p.alive = false;
      delete this.ballots[p.id];
      if (wasAlive && this.phase !== 'final') {
        this.say(`${p.name} виходить із гри`);
        if (this.alive.length <= this.spots) this.finish();
        else if (wasCurrent) this.nextTurn();
        else if (this.phase === 'vote') {
          // хто голосував проти нього, голосує ще раз
          for (const [k, v] of Object.entries(this.ballots)) if (v === p.id) delete this.ballots[k];
          if (this.tied) { this.tied = this.tied.filter(id => id !== p.id); if (this.tied.length < 2) this.tied = null; }
          this.checkBallots();
        }
      }
    }
    if (this.hostId === p.id) this.passHost();
  }

  // --- хто на зв'язку ---
  missing(live) { return this.players.filter(p => p.online && !live.has(p.id)); }
  hostLost() {
    const h = this.get(this.hostId);
    return !!h && !h.online && Date.now() - (h.gone ?? 0) > HOST_WAIT_MS && this.players.some(p => p.online && !p.left);
  }
  offline(p) { p.online = false; p.gone = Date.now(); }
  arrive(p, live) {
    this.missing(live).forEach(x => this.offline(x));
    // усі були відключені: даємо час роздивитись, перш ніж таймер спливе
    if (this.endsAt && !this.players.some(x => x.online)) this.endsAt = Math.max(this.endsAt, Date.now() + 15000);
    p.online = true;
    const host = this.get(this.hostId);
    if (p.id === this.ownerId) this.hostId = p.id;
    else if (!host || host.left) this.passHost();
  }

  passHost() {
    const next = this.players.find(p => p.online && !p.left) ?? this.players.find(p => !p.left);
    this.hostId = next?.id ?? null;
  }

  // --- роздача ---
  themeFor() { return this.settings.mix ? pick(this.settings.themes) : this.world.theme; }

  draw(cat) {
    const theme = THEMES[this.themeFor()];
    const own = theme[cat] ?? [], common = COMMON[cat] ?? [];
    const used = this.used[cat] ??= new Set();
    const free = a => a.filter(x => !used.has(x));
    let pool = randomInt(100) < 70 ? free(own) : free(common);
    if (!pool.length) pool = free([...own, ...common]);
    if (!pool.length) pool = [...own, ...common];
    const v = pick(pool);
    used.add(v);
    return v;
  }

  drawHealth() {
    const v = this.draw('health');
    return v[0] === '+' ? v.slice(1) : `${v}, ступінь ${between(1, 10) * 10}%`;
  }
  drawJob(p) { return `${this.draw('job')}, стаж ${years(between(1, Math.min(40, Math.max(1, p.age - 16))))}`; }

  deal(p) {
    const [race, range] = this.draw('race').split('|');
    const [lo, hi] = (range ?? '18-80').split('-').map(Number);
    p.age = between(lo, hi);
    const man = randomInt(2) === 0;
    // 60% гравців отримують розмір, решта картку зі списку
    const body = randomInt(100) >= 60 ? this.draw('body') : man ? `Хуй ${between(4, 27)} см` : `Цицьки, розмір ${between(0, 7)}`;
    const child = randomInt(100) < 15 ? ', безпліддя' : '';
    p.cards = {
      race, job: this.drawJob(p),
      bio: `${man ? 'Чоловік' : 'Жінка'}, ${years(p.age)}${child}`, body,
      health: this.drawHealth(), hobby: this.draw('hobby'), phobia: this.draw('phobia'),
      trait: this.draw('trait'), bag: this.draw('bag'), fact: this.draw('fact'),
    };
    Object.assign(p, { open: [], alive: true, immune: false, mute: false, double: false, specialUsed: false });
  }

  start() {
    this.players = this.players.filter(p => !p.left);
    const n = this.players.length;
    if (n < MIN_PLAYERS) fail(`Треба хоча б ${MIN_PLAYERS} гравці`);
    this.reset();
    this.spots = Math.min(this.settings.spots || Math.floor(n / 2), n - 1);
    const key = pick(this.settings.themes), t = THEMES[key];
    const [title, text] = pick(t.disaster).split('|');
    this.world = {
      theme: key, title, text, place: pick(t.place), area: between(4, 40) * 10,
      time: pick(['3 місяці', '6 місяців', '1 рік', '2 роки', '5 років', '10 років']),
      food: pick(['Їжі вистачить на весь строк', 'Їжі вистачить на половину строку', 'Їжі на два місяці, далі самі', 'Їжі повно, але вся однакова', 'Їжі немає, є насіння і ґрунт']),
      has: shuffle([...t.has]).slice(0, 3),
    };
    this.crises = shuffle([...t.crisis]).slice(0, 2);
    const deck = shuffle(Object.keys(SPECIALS));
    this.players.forEach((p, i) => { this.deal(p); p.special = deck[i % deck.length]; });
    this.startRound();
  }

  // --- хід гри ---
  timeUp() {
    if (this.phase === 'talk') this.afterTalk();
    else if (this.phase === 'vote') this.tally();
    else if (this.phase === 'result') this.afterResult();
  }
  setTimer(sec) { this.endsAt = sec ? Date.now() + sec * 1000 : 0; }
  // Час відлічує сервер. Копій може бути кілька, тож спрацьовує лише перша
  tick() {
    if (!this.endsAt || Date.now() < this.endsAt) return false;
    this.timeUp();
    return true;
  }

  startRound() {
    this.round++;
    this.players.forEach(p => { p.immune = false; });
    const a = this.alive.map(p => p.id), s = (this.round - 1) % a.length;
    this.order = [...a.slice(s), ...a.slice(0, s)];
    this.turn = -1;
    // скільки вигнань у цьому раунді: рівномірно, із запасом на кінець
    this.votesLeft = Math.floor((a.length - this.spots) / (this.settings.rounds - this.round + 1));
    this.phase = 'reveal';
    this.setTimer(0);
    this.nextTurn();
  }

  closed(p) { return Object.keys(CATS).filter(c => !p.open.includes(c)); }

  nextTurn() {
    this.shown = false;
    do this.turn++; while (this.turn < this.order.length && !this.get(this.order[this.turn]).alive);
    if (this.turn >= this.order.length) {
      // перший раунд без вигнання: розмову пропускаємо
      if (this.round === 1 && !this.votesLeft) return this.startRound();
      this.phase = 'talk';
      this.setTimer(this.settings.talk);
    } else if (!this.closed(this.get(this.order[this.turn])).length) this.shown = true;
  }

  reveal(p, cat) {
    p.open.push(cat);
    this.say(`${p.name} відкриває «${CATS[cat]}»: ${p.cards[cat]}`);
  }

  afterTalk() {
    if (this.votesLeft > 0) this.startVote();
    else if (this.alive.length <= this.spots) this.finish();
    else this.startRound();
  }

  startVote(tied = null, votes = []) {
    this.phase = 'vote';
    this.ballots = {};
    this.tied = tied;
    this.tieVotes = votes;
    this.setTimer(VOTE_SEC);
    if (!this.voters().length) this.tally();
  }

  candidates() {
    const free = this.alive.filter(p => !p.immune);
    const list = this.tied ? free.filter(p => this.tied.includes(p.id)) : free;
    return list.length ? list : this.alive;
  }
  voters() {
    const c = this.candidates();
    return this.alive.filter(p => !p.mute && c.some(x => x !== p));
  }
  checkBallots() {
    if (this.voters().every(p => this.ballots[p.id])) this.tally();
  }

  tally() {
    const cand = this.candidates(), score = Object.fromEntries(cand.map(p => [p.id, 0]));
    for (const [from, to] of Object.entries(this.ballots)) if (to in score) score[to] += this.get(from).double ? 2 : 1;
    const max = Math.max(...Object.values(score));
    const top = cand.filter(p => score[p.id] === max);
    const votes = Object.entries(this.ballots).map(([f, t]) => ({ from: f, to: t, x2: !!this.get(f).double }));
    if (top.length > 1 && !this.tied && max > 0) {
      this.say(`Нічия: ${top.map(p => p.name).join(', ')}. Переголосування`);
      return this.startVote(top.map(p => p.id), votes);
    }
    const out = pick(top);
    out.alive = false;
    out.open = Object.keys(CATS);
    this.players.forEach(p => { p.mute = false; p.double = false; });
    this.votesLeft--;
    this.tied = null;
    this.result = { out: out.id, votes, lot: top.length > 1, at: Date.now() };
    if (votes.length) this.say(`Голоси: ${votes.map(v => `${this.get(v.from).name} → ${this.get(v.to).name}`).join(', ')}`);
    this.say(`${out.name} лишається зовні${top.length > 1 ? ' (вирішив жереб)' : ''}`);
    this.phase = 'result';
    this.setTimer(RESULT_SEC);
  }

  afterResult() {
    if (this.alive.length <= this.spots) this.finish();
    else if (this.votesLeft > 0) this.startVote();
    else this.startRound();
  }

  finish() {
    this.phase = 'final';
    this.verdict = {};
    this.setTimer(0);
    this.players.forEach(p => { p.open = Object.keys(CATS); });
    this.say(`Двері зачинено. Усередині: ${this.alive.map(p => p.name).join(', ')}`);
  }

  special(p, targetId) {
    if (!['reveal', 'talk'].includes(this.phase)) fail('Зараз спецкарту грати не можна');
    if (!p.alive || p.specialUsed) fail('Спецкарта вже недоступна');
    const s = SPECIALS[p.special], t = s.target ? this.get(targetId) : null;
    if (s.target && (!t || !t.alive || t === p)) fail('Обери живого гравця');
    const show = (x, c) => { if (!x.open.includes(c)) x.open.push(c); };
    const swap = c => { [p.cards[c], t.cards[c]] = [t.cards[c], p.cards[c]]; show(p, c); show(t, c); };
    const mix = c => { const a = this.alive, v = shuffle(a.map(x => x.cards[c])); a.forEach((x, i) => { x.cards[c] = v[i]; }); };
    let extra = '';
    switch (p.special) {
      case 'heal': p.cards.health = 'Абсолютно здоровий організм'; show(p, 'health'); break;
      case 'swapHealth': swap('health'); break;
      case 'swapBag': swap('bag'); break;
      case 'swapJob': swap('job'); break;
      case 'steal': p.cards.bag += ` + ${t.cards.bag}`; t.cards.bag = 'Порожні кишені'; show(p, 'bag'); show(t, 'bag'); break;
      case 'rerollJob': t.cards.job = this.drawJob(t); show(t, 'job'); extra = `: ${t.cards.job}`; break;
      case 'rerollHealth': t.cards.health = this.drawHealth(); show(t, 'health'); extra = `: ${t.cards.health}`; break;
      case 'rerollRace': p.cards.race = this.draw('race').split('|')[0]; show(p, 'race'); extra = `: ${p.cards.race}`; break;
      case 'search': {
        const c = this.closed(t);
        if (!c.length) fail('У цього гравця все відкрито');
        const k = pick(c); show(t, k); extra = `: ${CATS[k]}, ${t.cards[k]}`; break;
      }
      case 'immune': p.immune = true; break;
      case 'mute': t.mute = true; break;
      case 'double': p.double = true; break;
      case 'mixBags': mix('bag'); break;
      case 'mixPhobias': mix('phobia'); break;
      case 'bed': this.spots++; break;
    }
    p.specialUsed = true;
    this.say(`${p.name} грає «${s.name}»${t ? ` на гравця ${t.name}` : ''}${extra}`);
    if (this.alive.length <= this.spots) this.finish();
    else this.votesLeft = Math.min(this.votesLeft, this.alive.length - this.spots);
  }

  act(p, m) {
    const host = () => p.id === this.hostId || fail('Це може тільки ведучий');
    const phase = (...x) => x.includes(this.phase) || fail('Запізно, гра вже пішла далі');
    const mine = this.order[this.turn] === p.id;
    switch (m.t) {
      case 'settings': {
        host(); phase('lobby');
        const s = m.s ?? {}, o = this.settings;
        if (Array.isArray(s.themes)) {
          const list = Object.keys(THEMES).filter(k => s.themes.includes(k));
          if (!list.length) fail('Лиши хоча б одну тему');
          o.themes = list;
        }
        if (typeof s.mix === 'boolean') o.mix = s.mix;
        const num = (k, lo, hi) => { if (Number.isInteger(s[k]) && s[k] >= lo && s[k] <= hi) o[k] = s[k]; };
        num('spots', 0, MAX_PLAYERS - 1); num('rounds', 3, 8); num('talk', 0, 900);
        break;
      }
      case 'start': host(); phase('lobby'); this.start(); break;
      case 'reveal': {
        phase('reveal');
        if (!mine) fail('Зараз не твій хід');
        if (this.shown) fail('У цьому раунді ти вже відкрив картку');
        if (!this.closed(p).includes(m.cat)) fail('Цю картку вже відкрито');
        if (this.round === 1 && m.cat !== 'bio' && !p.open.includes('bio')) fail('У першому раунді всі відкривають стать і вік');
        this.reveal(p, m.cat); this.shown = true;
        if (this.round === 1) this.nextTurn(); // стать і вік пояснювати не треба
        break;
      }
      case 'endTurn':
        phase('reveal');
        if (!mine) { host(); if (m.who !== this.order[this.turn]) fail('Хід уже перейшов далі'); }
        if (!this.shown) {
          if (mine) fail('Спочатку відкрий картку');
          const cur = this.get(this.order[this.turn]), c = this.closed(cur);
          this.reveal(cur, this.round === 1 && c.includes('bio') ? 'bio' : pick(c));
        }
        this.nextTurn();
        break;
      case 'moreTime':
        host(); phase('talk');
        if (this.endsAt) this.setTimer(Math.ceil((this.endsAt - Date.now()) / 1000) + 60);
        break;
      case 'endTalk': host(); phase('talk'); this.afterTalk(); break;
      case 'vote':
        phase('vote');
        if (!this.voters().includes(p)) fail('Ти зараз не голосуєш');
        if (m.to === p.id || !this.candidates().some(x => x.id === m.to)) fail('Проти цього гравця голосувати не можна');
        this.ballots[p.id] = m.to;
        this.checkBallots();
        break;
      case 'endVote': host(); phase('vote'); this.tally(); break;
      case 'next': host(); phase('result'); this.afterResult(); break;
      case 'special': this.special(p, m.to); break;
      case 'verdict': phase('final'); this.verdict[p.id] = !!m.yes; break;
      case 'again': host(); phase('final'); this.players = this.players.filter(x => !x.left);
        this.players.forEach(x => { x.alive = true; x.cards = {}; x.open = []; }); this.reset(); break;
      case 'kick': {
        host();
        const x = this.get(m.id);
        if (!x || x === p) fail('Немає кого прибирати');
        x.kicked = true;
        this.kicked = [...this.kicked, x.id].slice(-50);
        this.remove(x);
        break;
      }
      case 'leave': this.remove(p); break;
      default: fail('Невідома дія');
    }
  }

  // --- збереження ---
  toJSON() { return { ...this, used: Object.fromEntries(Object.entries(this.used).map(([k, v]) => [k, [...v]])) }; }
  static restore(data) {
    const r = Object.assign(new Room(data.code), data);
    r.used = Object.fromEntries(Object.entries(data.used).map(([k, v]) => [k, new Set(v)]));
    return r;
  }

  // Кожен бачить чужі закриті картки лише як null
  view(me) {
    const voting = this.phase === 'vote';
    const v = Object.values(this.verdict);
    return {
      code: this.code, now: Date.now(), phase: this.phase, round: this.round, settings: this.settings,
      hostId: this.hostId, me: me.id, spots: this.spots, world: this.world, endsAt: this.endsAt,
      current: this.phase === 'reveal' ? this.order[this.turn] : null, shown: this.shown,
      votesLeft: this.votesLeft, result: this.result, log: this.log.slice(-40),
      candidates: voting ? this.candidates().map(p => p.id) : [],
      voters: voting ? this.voters().map(p => p.id) : [],
      tied: !!this.tied, tieVotes: this.tieVotes, myVote: this.ballots[me.id] ?? null,
      crises: this.phase === 'final' ? this.crises : [],
      verdict: { yes: v.filter(Boolean).length, no: v.filter(x => !x).length, mine: this.verdict[me.id] ?? null },
      special: me.special && this.phase !== 'lobby' ? { ...SPECIALS[me.special], used: me.specialUsed } : null,
      players: this.players.map(p => ({
        id: p.id, name: p.name, online: p.online, alive: p.alive, left: p.left, open: p.open,
        immune: !!p.immune, mute: !!p.mute, voted: voting && !!this.ballots[p.id],
        cards: Object.fromEntries(Object.keys(CATS).map(c => [c, p === me || p.open.includes(c) ? p.cards[c] ?? null : null])),
      })),
    };
  }
}
