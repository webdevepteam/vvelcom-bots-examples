'use strict';
// Логика программы лояльности «Кофейня №16» без HTTP и бота. Все функции асинхронные и работают через
// хранилище store (см. store.js): cards/<user>, qr/<код>, baristas/<user>, invites/<код>, daily/<дата>, meta/seq.
// Порядок записи в confirmQr выбран так, чтобы сбой никогда не начислил дважды: сначала QR помечается
// использованным, потом меняется карта.
const crypto = require('node:crypto');

const REWARDS = {
  small: { cost: 10, title: 'Маленький кофе' },
  large: { cost: 20, title: 'Большой кофе' }
};
const MAX_AMOUNT = 100;                  // за один раз больше кружек начислить нельзя (защита от опечатки)
const QR_TTL_MS = 2 * 60 * 1000;         // QR действителен 2 минуты, затем клиент выпускает новый
const CONFIRM_GRACE_MS = 3 * 60 * 1000;  // после успешного сканирования бариста может спокойно выбрать и подтвердить
const INVITE_TTL_MS = 24 * 3600 * 1000;
const KEEP_MS = 24 * 3600 * 1000;
const EVENTS_LIMIT = 20;
const TZ_HOURS = Number(process.env.TZ_OFFSET_HOURS ?? 3);   // границы «сегодня» в сводке; по умолчанию Москва

const RULES_TEXT = [
  '☕ Кофейня №16 — бонусная карта',
  '',
  'За каждую оплаченную кружку кофе — одна печать.',
  '• 10 печатей — маленький кофе в подарок',
  '• 20 печатей — большой кофе в подарок',
  'При выдаче подарка списывается его стоимость, остаток печатей сохраняется.',
  '',
  'Откройте карту, покажите QR бариста — и печати появятся на карте.'
].join('\n');

function plural(n, one, few, many) {
  const a = n % 10, b = n % 100;
  return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && !(b >= 12 && b <= 14) ? few : many;
}
const stampWord = (n) => plural(n, 'печать', 'печати', 'печатей');

// Платформа не всегда отдаёт имя (вместо него «Пользователь»), поэтому ему не доверяем.
function displayName(me) {
  if (me.username) return '@' + me.username;
  if (me.firstName && me.firstName !== 'Пользователь') return me.firstName;
  return 'ID ' + String(me.userId).slice(-4);
}

function progressLine(balance) {
  const left = (cost) => `${cost - balance} ${stampWord(cost - balance)}`;
  if (balance < REWARDS.small.cost) return `\nДо маленького кофе: ${left(REWARDS.small.cost)}.`;
  if (balance < REWARDS.large.cost) return `\nМаленький кофе уже доступен. До большого: ${left(REWARDS.large.cost)}.`;
  return '\nДоступны маленький и большой кофе.';
}

const pad = (n) => String(n).padStart(4, '0');
const publicCard = (c) => ({ number: pad(c.number), stamps: c.stamps });
const publicConfig = () => ({ rewards: REWARDS, maxAmount: MAX_AMOUNT });
const dayKey = (now) => new Date(now + TZ_HOURS * 3600000).toISOString().slice(0, 10);

async function getCard(s, userId, now) {
  let c = await s.get('cards', userId);
  if (!c) {
    const meta = (await s.get('meta', 'seq')) || { n: 0 };
    meta.n += 1;
    await s.set('meta', 'seq', meta);
    c = { number: meta.n, stamps: 0, seq: 0, events: [], qr: '', at: now };
    await s.set('cards', userId, c);
  }
  return c;
}

// ---------- QR ----------
const CODE_RE = /^C16:([A-Za-z0-9_-]{22})$/;
const qrId = (code) => { const m = CODE_RE.exec(code); return m ? m[1] : ''; };

async function sweep(s, now) {
  for (const id of await s.list('qr')) {
    const q = await s.get('qr', id);
    if (!q || now - (q.status === 'done' ? q.doneAt : q.exp) > KEEP_MS) await s.del('qr', id);
  }
  for (const t of await s.list('invites')) {
    const inv = await s.get('invites', t);
    if (!inv || inv.exp < now - KEEP_MS) await s.del('invites', t);
  }
}

async function issueQr(s, userId, type, reward, now) {
  if (type !== 'earn' && type !== 'redeem') return { error: 'bad_type', status: 400 };
  const card = await getCard(s, userId, now);
  let cost = 0;
  if (type === 'redeem') {
    if (!REWARDS[reward]) return { error: 'bad_reward', status: 400 };
    cost = REWARDS[reward].cost;
    if (card.stamps < cost) return { error: 'insufficient', status: 422, balance: card.stamps, cost };
  } else reward = '';
  // У гостя один действующий QR: новый отменяет прежний.
  if (card.qr) await s.del('qr', card.qr);
  const id = crypto.randomBytes(16).toString('base64url');
  await s.set('qr', id, { userId, type, reward, cost, exp: now + QR_TTL_MS, status: 'new', at: now });
  card.qr = id;
  await s.set('cards', userId, card);
  return { code: 'C16:' + id, type, reward, cost, ttl: QR_TTL_MS / 1000 };
}

async function cancelQr(s, userId, code) {
  const id = qrId(code), q = id && await s.get('qr', id);
  if (q && q.userId === userId && q.status === 'new') await s.del('qr', id);
}

// Общая проверка кода для просмотра и подтверждения.
async function lookup(s, code, baristaId, now) {
  const id = qrId(code), q = id && await s.get('qr', id);
  if (!q) return { error: 'bad_code', status: 422 };
  if (q.userId === baristaId) return { error: 'self_operation', status: 403 };
  if (q.status === 'done') return { error: 'used', status: 409, id, q, result: q.result };
  const until = q.scannedAt && q.scannedAt <= q.exp ? Math.max(q.exp, q.scannedAt + CONFIRM_GRACE_MS) : q.exp;
  if (now > until) return { error: 'expired', status: 410 };
  return { id, q };
}

async function inspectQr(s, code, baristaId, now) {
  const r = await lookup(s, code, baristaId, now);
  if (r.error) return { error: r.error, status: r.status, result: r.result };
  const card = await getCard(s, r.q.userId, now);
  const guest = { number: pad(card.number), stamps: card.stamps };
  if (r.q.type === 'redeem' && card.stamps < r.q.cost) return { error: 'insufficient', status: 422, guest, cost: r.q.cost };
  if (!r.q.scannedAt) { r.q.scannedAt = now; await s.set('qr', r.id, r.q); }
  return { ok: true, op: { type: r.q.type, reward: r.q.reward, cost: r.q.cost, title: r.q.reward ? REWARDS[r.q.reward].title : '' }, guest };
}

async function confirmQr(s, code, baristaId, amount, now) {
  const r = await lookup(s, code, baristaId, now);
  // Повторное «ОК» по тому же коду возвращает прежний результат и ничего не меняет.
  if (r.error === 'used') return { repeat: true, result: r.result, guestId: r.q.userId };
  if (r.error) return r;
  const q = r.q, card = await getCard(s, q.userId, now);
  const res = { type: q.type, at: now };
  let balance;
  if (q.type === 'earn') {
    const n = Number(amount);
    if (!Number.isInteger(n) || n < 1 || n > MAX_AMOUNT) return { error: 'bad_amount', status: 422 };
    res.amount = n;
    balance = card.stamps + n;
  } else {
    if (card.stamps < q.cost) return { error: 'insufficient', status: 422, cost: q.cost, guest: { number: pad(card.number), stamps: card.stamps } };
    Object.assign(res, { reward: q.reward, cost: q.cost, title: REWARDS[q.reward].title });
    balance = card.stamps - q.cost;
  }
  res.balance = balance;
  // 1) QR становится использованным, 2) меняется карта.
  q.status = 'done'; q.doneAt = now; q.result = res; q.baristaId = baristaId;
  await s.set('qr', r.id, q);
  card.stamps = balance; card.seq += 1;
  if (card.qr === r.id) card.qr = '';
  card.events.push({ seq: card.seq, ...res });
  if (card.events.length > EVENTS_LIMIT) card.events.shift();
  await s.set('cards', q.userId, card);
  await recordStats(s, res, baristaId, now);
  return { result: res, guestId: q.userId };
}

async function recordStats(s, res, baristaId, now) {
  const key = dayKey(now);
  const d = (await s.get('daily', key)) || { earns: 0, stamps: 0, small: 0, large: 0 };
  if (res.type === 'earn') { d.earns += 1; d.stamps += res.amount; } else d[res.reward] += 1;
  await s.set('daily', key, d);
  const b = await s.get('baristas', baristaId);
  if (b) { b.ops = (b.ops || 0) + 1; await s.set('baristas', baristaId, b); }
}

// ---------- бариста и приглашения ----------
async function createInvite(s, byId, now) {
  const t = crypto.randomBytes(12).toString('base64url');
  await s.set('invites', t, { by: byId, at: now, exp: now + INVITE_TTL_MS, used: '' });
  return t;
}
// Ссылка-приглашение срабатывает один раз и только до окончания срока.
async function redeemInvite(s, token, me, now) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(token)) return false;
  const inv = await s.get('invites', token);
  if (!inv || inv.used || inv.exp < now) return false;
  inv.used = me.userId;
  await s.set('invites', token, inv);
  await s.set('baristas', me.userId, { name: displayName(me), at: now, ops: 0 });
  return true;
}
async function allBaristas(s) {
  const out = {};
  for (const id of await s.list('baristas')) out[id] = await s.get('baristas', id);
  return out;
}

// ---------- сводка ----------
async function stats(s, now) {
  const today = dayKey(now), weekFrom = dayKey(now - 6 * 86400000);
  const zero = () => ({ earns: 0, stamps: 0, small: 0, large: 0 });
  const out = { today: zero(), week: zero(), total: zero() };
  const add = (to, d) => { for (const k of Object.keys(to)) to[k] += d[k] || 0; };
  for (const key of await s.list('daily')) {
    const d = await s.get('daily', key);
    if (!d) continue;
    add(out.total, d);
    if (key >= weekFrom) add(out.week, d);
    if (key === today) add(out.today, d);
  }
  const cards = await s.list('cards');
  out.guests = cards.length;
  out.stampsOnHand = 0;
  for (const id of cards) out.stampsOnHand += ((await s.get('cards', id)) || {}).stamps || 0;
  out.baristas = (await s.list('baristas')).length;
  return out;
}

module.exports = { REWARDS, MAX_AMOUNT, QR_TTL_MS, RULES_TEXT, plural, stampWord, displayName, progressLine,
  getCard, publicCard, publicConfig, sweep, issueQr, cancelQr, inspectQr, confirmQr, createInvite, redeemInvite, allBaristas, stats };
