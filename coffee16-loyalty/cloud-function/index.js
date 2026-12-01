'use strict';
// «Кофейня №16»: Yandex Cloud Function, Node.js 22, обработчик index.handler, без зависимостей.
//   POST /                 {action, initData, …}  API для мини-приложения (me, qr, qr_cancel, scan, confirm, stats)
//   POST /?mode=webhook                           апдейты бота (сообщения и нажатия кнопок)
//   GET  /                                        статус без секретов
//
// Env:
//   VVELCOM_BOT_TOKEN        токен бота из @VVbotMother (проверка initData, Bot API)
//   VVELCOM_WEBHOOK_SECRET   секрет webhook
//   ALLOWED_ORIGINS          origin статического Web App без пути, через запятую
//   WEBAPP_URL               https-адрес index.html (его открывают кнопки бота)
//   BOT_USERNAME             username бота без @ (ссылка-приглашение бариста); иначе берётся из getMe
//   OWNER_ID                 id владельца; иначе owner_id из getMe
//   FUNCTION_URL             адрес самой функции для webhook; иначе https://functions.yandexcloud.net/<id из контекста вызова>
//   COFFEE_STORAGE_DIR       смонтированное хранилище, по умолчанию /function/storage/coffee16
//   TZ_OFFSET_HOURS          часовой пояс сводки, по умолчанию 3 (Москва)
//   DEV_AUTH=1               только для локальной отладки: initData «dev:<id>:<имя>[:<start_param>]» без подписи
const crypto = require('node:crypto');
const core = require('./core');
const { fileStore } = require('./store');

const BOT_API = (process.env.BOT_API || 'https://apibots.vvelcom.online').replace(/\/$/, '');
const SHORTLINK_BASE = (process.env.SHORTLINK_BASE || 'https://uvvel.com').replace(/\/$/, '');
const MAX_BODY_BYTES = 8 * 1024;
const MAX_AUTH_AGE = Number(process.env.MAX_AUTH_AGE_SEC || 86400);

let store = null;
const getStore = () => store || (store = fileStore(process.env.COFFEE_STORAGE_DIR || '/function/storage/coffee16'));
const useStore = (s) => { store = s; };   // для тестов
let botInfo = null;                       // getMe живёт, пока жив экземпляр функции

// ---------- HTTP-утилиты ----------
function allowedOrigin(origin) {
  if (!origin) return '';
  // В переменной можно указать адрес с путём или слэшем на конце: сравнивается только origin.
  const list = (process.env.ALLOWED_ORIGINS || '').split(',').map((v) => v.trim()).filter(Boolean)
    .map((v) => { try { return new URL(v).origin; } catch { return v; } });
  return list.includes(origin) ? origin : '';
}
function result(statusCode, data, origin = '') {
  const allowed = allowedOrigin(origin);
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Origin',
      ...(allowed ? { 'Access-Control-Allow-Origin': allowed, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' } : {})
    },
    body: JSON.stringify(data)
  };
}
const headersOf = (event) => Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
function parseBody(event) {
  const raw = event.body;
  if (raw && typeof raw === 'object' && !event.isBase64Encoded) return raw;
  if (typeof raw !== 'string') throw new Error('INVALID_BODY');
  const text = event.isBase64Encoded ? Buffer.from(raw, 'base64').toString('utf8') : raw;
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new Error('BODY_TOO_LARGE');
  return JSON.parse(text);
}
function sameSecret(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ---------- подпись initData ----------
function verifyInitData(initData, now = Date.now()) {
  const token = process.env.VVELCOM_BOT_TOKEN || '';
  if (typeof initData !== 'string' || initData.length > 4096) return null;
  if (process.env.DEV_AUTH === '1' && initData.startsWith('dev:')) {
    const p = initData.split(':');
    if (!/^\d{1,15}$/.test(p[1] || '')) return null;
    return { userId: p[1], username: '', firstName: p[2] || 'Гость', startParam: p[3] || '' };
  }
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!token || !hash || !/^[0-9a-f]{64}$/i.test(hash) || params.getAll('hash').length !== 1) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  if (!sameSecret(hash.toLowerCase(), crypto.createHmac('sha256', secret).update(check).digest('hex'))) return null;
  const age = now / 1000 - Number(params.get('auth_date') || 0);
  if (!(age >= -60 && age <= MAX_AUTH_AGE)) return null;
  let user;
  try { user = JSON.parse(params.get('user') || ''); } catch { return null; }
  if (!user || !/^[\w-]{1,128}$/.test(String(user.id ?? ''))) return null;
  return { userId: String(user.id), username: user.username || '', firstName: user.first_name || '', startParam: params.get('start_param') || '' };
}

// ---------- Bot API ----------
async function botCall(method, payload = {}) {
  const token = process.env.VVELCOM_BOT_TOKEN;
  if (!token) throw new Error('MISSING_BOT_TOKEN');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`${BOT_API}/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: ctrl.signal });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(String(data.description || `HTTP ${res.status}`).slice(0, 150));
    return data.result;
  } finally { clearTimeout(timer); }
}
// Сообщение в чат не должно ломать операцию: ошибка идёт только в лог (без токена и initData).
const tell = (chatId, text, extra = {}) => (process.env.VVELCOM_BOT_TOKEN
  ? botCall('sendMessage', { chat_id: chatId, text, ...extra }).catch((e) => console.warn('sendMessage failed:', e.message))
  : Promise.resolve());
async function bot() {
  if (!botInfo) {
    botInfo = { username: (process.env.BOT_USERNAME || '').replace(/^@/, ''), ownerId: process.env.OWNER_ID ? String(process.env.OWNER_ID) : '' };
    if (process.env.VVELCOM_BOT_TOKEN && (!botInfo.username || !botInfo.ownerId)) {
      try {
        const me = await botCall('getMe');
        botInfo.username = botInfo.username || me.username || '';
        botInfo.ownerId = botInfo.ownerId || (me.owner_id ? String(me.owner_id) : '');
      } catch (e) { console.warn('getMe failed:', e.message); botInfo = null; return { username: '', ownerId: process.env.OWNER_ID || '' }; }
    }
  }
  return botInfo;
}

// ---------- webhook регистрирует сама функция ----------
// При старте экземпляра (первый запрос после «простоя») спрашиваем getWebhookInfo; если webhook нет или он смотрит
// не на эту функцию, вызываем setWebhook. Пока не получилось, пробуем снова на следующем запросе.
let webhookState = '';   // '' — ещё не проверяли; 'ok' / 'registered' — готово; иначе текст ошибки (виден в GET /)
async function ensureWebhook(context) {
  if (webhookState === 'ok' || webhookState === 'registered') return;
  const token = process.env.VVELCOM_BOT_TOKEN, secret = process.env.VVELCOM_WEBHOOK_SECRET;
  if (!token) { webhookState = 'нет VVELCOM_BOT_TOKEN'; return; }
  if (!secret) { webhookState = 'нет VVELCOM_WEBHOOK_SECRET'; return; }
  const base = process.env.FUNCTION_URL || (context && context.functionId ? `https://functions.yandexcloud.net/${context.functionId}` : '');
  if (!base) { webhookState = 'неизвестен адрес функции: задайте FUNCTION_URL'; return; }
  const url = base.split('?')[0] + '?mode=webhook';
  try {
    const info = (await botCall('getWebhookInfo')) || {};
    if (info.url === url && !info.paused && !info.is_paused) { webhookState = 'ok'; return; }
    await botCall('setWebhook', { url, secret_token: secret, allowed_updates: ['message', 'callback_query'] });
    webhookState = 'registered';
    console.log('webhook зарегистрирован');
  } catch (e) { webhookState = `ошибка: ${e.message}`; console.warn('ensureWebhook:', e.message); }
}

// ---------- меню у поля ввода ----------
// Список команд у API общий для всех, а кнопка «Меню» задаётся по чату: гость видит кнопку-карту,
// бариста — «Сканер», владелец — список команд (/scan, /stats, /staff). Лишнего гость не видит.
const COMMANDS = [
  { command: 'scan', description: 'Сканер QR' },
  { command: 'stats', description: 'Сводка' },
  { command: 'staff', description: 'Бариста: выдать или отозвать доступ' },
  { command: 'card', description: 'Моя бонусная карта' }
];
let menuReady = false;
async function setupMenu() {
  if (menuReady || !process.env.VVELCOM_BOT_TOKEN) return;
  try {
    await botCall('setMyCommands', { commands: COMMANDS });
    const url = webAppUrl();
    await botCall('setChatMenuButton', { menu_button: url ? { type: 'web_app', text: 'Карта', web_app: { url } } : { type: 'default' } });
    menuReady = true;
  } catch (e) { console.warn('setupMenu:', e.message); }
}
const menuSynced = new Map();   // userId -> роль, для которой кнопка уже выставлена (на время жизни экземпляра)
async function syncMenu(userId, role) {
  if (!process.env.VVELCOM_BOT_TOKEN || menuSynced.get(userId) === role) return;
  const url = webAppUrl('scan');
  const button = role === 'owner' ? { type: 'commands' }
    : role === 'barista' && url ? { type: 'web_app', text: 'Сканер', web_app: { url } }
    : role === 'guest' && webAppUrl() ? { type: 'web_app', text: 'Карта', web_app: { url: webAppUrl() } }
    : { type: 'default' };
  try { await botCall('setChatMenuButton', { chat_id: userId, menu_button: button }); menuSynced.set(userId, role); }
  catch (e) { console.warn('syncMenu:', e.message); }
}

// ---------- роли ----------
async function roleOf(userId) {
  if ((await bot()).ownerId === userId) return 'owner';
  return (await getStore().get('baristas', userId)) ? 'barista' : 'guest';
}
const isStaff = (role) => role === 'owner' || role === 'barista';

// ---------- кнопки и тексты бота ----------
const webAppUrl = (mode) => {
  const url = (process.env.WEBAPP_URL || '').trim();
  if (!/^https:\/\//.test(url)) return '';
  return mode ? `${url}${url.includes('?') ? '&' : '?'}mode=${mode}` : url;
};
const cardButton = (text = '☕ Открыть бонусную карту') => (webAppUrl() ? [{ text, web_app: { url: webAppUrl() } }] : []);
const scanButton = () => (webAppUrl('scan') ? [{ text: '📷 Открыть сканер', web_app: { url: webAppUrl('scan') } }] : []);
const rows = (...list) => list.filter((r) => r.length);

function menuFor(role) {
  if (role === 'guest') return { text: core.RULES_TEXT, markup: { inline_keyboard: rows(cardButton('Открыть бонусную карту')) } };
  if (role === 'barista') return { text: '☕ Вы бариста Кофейни №16.\n\nКнопка «Сканер» слева от поля ввода открывает камеру: отсканируйте QR гостя, выберите количество кружек и подтвердите.', markup: { inline_keyboard: [] } };
  return { text: '👑 Кофейня №16 — управление.\n\nКнопка «Меню» слева от поля ввода: /scan — сканер, /stats — сводка, /staff — выдать или отозвать доступ бариста, /card — своя карта.', markup: { inline_keyboard: [] } };
}
function statsText(s) {
  const line = (label, p) => `${label}: начислений ${p.earns} (${p.stamps} ${core.stampWord(p.stamps)}), подарков ${p.small + p.large} (маленьких ${p.small}, больших ${p.large})`;
  return ['📊 Сводка «Кофейня №16»', '', line('Сегодня', s.today), line('7 дней', s.week), line('Всего', s.total), '',
    `👤 Гостей с картой: ${s.guests}`, `⭐ Печатей на руках: ${s.stampsOnHand}`, `👥 Бариста: ${s.baristas}`].join('\n');
}
async function staffView() {
  const list = await core.allBaristas(getStore());
  const ids = Object.keys(list);
  const text = '👥 Бариста\n\n' + (ids.length ? ids.map((id, i) => `${i + 1}. ${list[id].name} — операций: ${list[id].ops || 0}`).join('\n') : 'Пока никого. Нажмите «Выдать доступ» и отправьте ссылку сотруднику.');
  const kb = [[{ text: '➕ Выдать доступ', callback_data: 'c16:invite' }]];
  if (ids.length) kb.push([{ text: '➖ Отозвать доступ', callback_data: 'c16:revokelist' }]);
  kb.push([{ text: '← Меню', callback_data: 'c16:menu' }]);
  return { text, markup: { inline_keyboard: kb } };
}
async function resultMessage(guestId, r) {
  const text = r.type === 'earn'
    ? `☕ Начислено: +${r.amount} ${core.stampWord(r.amount)}\nНа карте: ${r.balance} ${core.stampWord(r.balance)}.${core.progressLine(r.balance)}`
    : `🎁 ${r.title} выдан. Списано: ${r.cost} ${core.stampWord(r.cost)}\nОсталось на карте: ${r.balance} ${core.stampWord(r.balance)}.${core.progressLine(r.balance)}`;
  await tell(guestId, text, { reply_markup: { inline_keyboard: rows(cardButton()) } });
}

// ---------- API мини-приложения ----------
async function api(action, me, body, now) {
  const s = getStore();
  if (action === 'me') {
    let role = await roleOf(me.userId), joined = false;
    // Приглашение приходит как start_param подписанной ссылки …?startapp=b_<код>.
    if (!isStaff(role) && /^b_/.test(me.startParam || '') && await core.redeemInvite(s, me.startParam.slice(2), me, now)) {
      joined = true; role = 'barista';
      const owner = (await bot()).ownerId;
      if (owner) await tell(owner, `✅ ${core.displayName(me)} теперь бариста.`);
    }
    syncMenu(me.userId, role).catch(() => {});
    const card = await core.getCard(s, me.userId, now);
    const since = Number.isInteger(body.since) && body.since >= 0 ? body.since : null;
    const events = since === null ? [] : card.events.filter((e) => e.seq > since && now - e.at < 10 * 60 * 1000);
    if (Math.random() < 0.02) core.sweep(s, now).catch(() => {});
    return [200, { role, joinedAsBarista: joined, card: core.publicCard(card), events, seq: card.seq, config: core.publicConfig() }];
  }
  if (action === 'qr') {
    const r = await core.issueQr(s, me.userId, String(body.type), String(body.reward || ''), now);
    return r.error ? [r.status || 422, r] : [200, r];
  }
  if (action === 'qr_cancel') { await core.cancelQr(s, me.userId, String(body.code || '')); return [200, { ok: true }]; }

  const role = await roleOf(me.userId);
  if (!isStaff(role)) return [403, { error: 'not_barista' }];
  if (action === 'scan') {
    const r = await core.inspectQr(s, String(body.code || ''), me.userId, now);
    return [r.error ? r.status || 422 : 200, r];
  }
  if (action === 'confirm') {
    const r = await core.confirmQr(s, String(body.code || ''), me.userId, body.amount, now);
    if (r.error) return [r.status || 422, r];
    if (!r.repeat) await resultMessage(r.guestId, r.result);
    return [200, { ok: true, result: r.result, repeat: Boolean(r.repeat) }];
  }
  if (action === 'stats') return role === 'owner' ? [200, await core.stats(s, now)] : [403, { error: 'not_owner' }];
  return [404, { error: 'not_found' }];
}

// ---------- webhook бота ----------
async function onCallback(q) {
  const from = String(q.from?.id || ''), data = String(q.data || '');
  const chatId = q.message?.chat?.id, messageId = q.message?.message_id;
  if (!/^c16:/.test(data) || !chatId) return;
  const answer = (extra = {}) => botCall('answerCallbackQuery', { callback_query_id: q.id, ...extra }).catch(() => {});
  const b = await bot();
  if (!b.ownerId || from !== b.ownerId) return answer({ text: 'Только для владельца' });
  const edit = (text, markup) => botCall('editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup: markup || { inline_keyboard: [] } })
    .catch((e) => (/not modified/i.test(e.message) ? null : tell(chatId, text, { reply_markup: markup })));
  const s = getStore(), [, cmd, arg] = data.split(':');

  if (cmd === 'stats') {
    await answer();
    const text = statsText(await core.stats(s, Date.now()));
    const markup = { inline_keyboard: [[{ text: '🔄 Обновить', callback_data: 'c16:stats:r' }, { text: '← Меню', callback_data: 'c16:menu' }]] };
    return arg === 'r' ? edit(text, markup) : tell(chatId, text, { reply_markup: markup });
  }
  if (cmd === 'staff') { await answer(); const v = await staffView(); return edit(v.text, v.markup); }
  if (cmd === 'menu') { await answer(); const m = menuFor('owner'); return edit(m.text, m.markup); }
  if (cmd === 'invite') {
    const token = await core.createInvite(s, from, Date.now());
    await answer();
    const link = b.username ? `${SHORTLINK_BASE}/@${b.username}?startapp=b_${token}` : '';
    return tell(chatId, link
      ? `🔑 Ссылка для нового бариста (действует 24 часа, сработает один раз):\n${link}\n\nОтправьте её сотруднику. Он откроет ссылку, и сканер станет ему доступен.`
      : '⚠ Не знаю username бота, поэтому не могу собрать ссылку. Укажите BOT_USERNAME в переменных функции.',
    { reply_markup: { inline_keyboard: [[{ text: '← К списку бариста', callback_data: 'c16:staff' }]] } });
  }
  if (cmd === 'revokelist') {
    await answer();
    const list = await core.allBaristas(s);
    const kb = Object.keys(list).map((id) => [{ text: `➖ ${list[id].name}`, callback_data: `c16:revoke:${id}` }]);
    kb.push([{ text: '← Назад', callback_data: 'c16:staff' }]);
    return edit('Чей доступ отозвать?', { inline_keyboard: kb });
  }
  if (cmd === 'revoke' && /^[\w-]{1,128}$/.test(arg || '')) {
    const had = await s.get('baristas', arg);
    if (had) { await s.del('baristas', arg); menuSynced.delete(arg); await syncMenu(arg, 'guest'); await tell(arg, 'Доступ к сканеру Кофейни №16 отозван.'); }
    await answer({ text: had ? 'Доступ отозван' : 'Уже отозван' });
    const v = await staffView();
    return edit(v.text, v.markup);
  }
  return answer();
}
async function onMessage(m) {
  if (!m.from || m.from.is_bot || !m.chat?.id || (m.chat.type && m.chat.type !== 'private')) return;
  const role = await roleOf(String(m.from.id));
  await setupMenu();
  await syncMenu(String(m.from.id), role);
  const cmd = (String(m.text || '').match(/^\/(\w+)/) || [])[1];
  if (cmd === 'card' && cardButton().length) return tell(m.chat.id, '☕ Ваша бонусная карта', { reply_markup: { inline_keyboard: [cardButton('Открыть бонусную карту')] } });
  if (cmd === 'scan' && isStaff(role) && scanButton().length) return tell(m.chat.id, '📷 Сканер QR гостя', { reply_markup: { inline_keyboard: [scanButton()] } });
  if (cmd === 'stats' && role === 'owner') {
    return tell(m.chat.id, statsText(await core.stats(getStore(), Date.now())), { reply_markup: { inline_keyboard: [[{ text: '🔄 Обновить', callback_data: 'c16:stats:r' }]] } });
  }
  if (cmd === 'staff' && role === 'owner') { const v = await staffView(); return tell(m.chat.id, v.text, { reply_markup: v.markup }); }
  const menu = menuFor(role);
  return tell(m.chat.id, menu.text, menu.markup.inline_keyboard.length ? { reply_markup: menu.markup } : {});
}
async function webhook(event) {
  const secret = process.env.VVELCOM_WEBHOOK_SECRET;
  const h = headersOf(event);
  if (!secret || !sameSecret(h['x-messenger-webhook-secret'] || h['x-telegram-bot-api-secret-token'] || '', secret)) return result(403, { ok: false, code: 'WEBHOOK_FORBIDDEN' });
  let update;
  try { update = parseBody(event); } catch { return result(400, { ok: false, code: 'BAD_UPDATE' }); }
  try {
    if (update.callback_query) await onCallback(update.callback_query);
    else if (update.message) await onMessage(update.message);
  } catch (e) { console.error('webhook failure:', e.message); }   // 200 в любом случае: повторы апдейта не нужны
  return result(200, { ok: true });
}

// ---------- точка входа ----------
async function handler(event = {}, context = {}) {
  await ensureWebhook(context);
  const method = (event.httpMethod || 'GET').toUpperCase();
  const origin = headersOf(event).origin || '';
  if (event.queryStringParameters?.mode === 'webhook') return method === 'POST' ? webhook(event) : result(405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
  // CORS — дополнительная защита, а не авторизация: подпись initData проверяется всегда.
  if (origin && !allowedOrigin(origin)) return result(403, { ok: false, code: 'ORIGIN_FORBIDDEN' });
  if (method === 'OPTIONS') return result(204, {}, origin);
  if (method === 'GET') return result(200, { ok: true, service: 'coffee16', configured: Boolean(process.env.VVELCOM_BOT_TOKEN), webhook: webhookState || 'не проверялся' }, origin);
  if (method !== 'POST') return result(405, { ok: false, code: 'METHOD_NOT_ALLOWED' }, origin);
  let body;
  try { body = parseBody(event); } catch { return result(400, { error: 'bad_request' }, origin); }
  const me = verifyInitData(body.initData);
  if (!me) return result(401, { error: 'bad_init_data' }, origin);
  try {
    const [code, out] = await api(String(body.action || ''), me, body, Date.now());
    return result(code, out, origin);
  } catch (e) {
    console.error('api failure:', body.action, e.message);
    return result(500, { error: 'server_error' }, origin);
  }
}

module.exports = { handler, verifyInitData, useStore };
