'use strict';
// Сквозная проверка сценария из ТЗ через handler облачной функции (без сети и бота, DEV_AUTH).
process.env.DEV_AUTH = '1';
process.env.OWNER_ID = '1';
process.env.ALLOWED_ORIGINS = 'https://app.example';
delete process.env.VVELCOM_BOT_TOKEN;

const test = require('node:test');
const assert = require('node:assert');
const { handler, useStore, verifyInitData } = require('../cloud-function/index');
const { memStore } = require('../cloud-function/store');
const core = require('../cloud-function/core');

const INVITE = 'inviteTokenForTests1';
const OWNER = 'dev:1:Владелец', BARISTA = 'dev:2:Бариста', BARISTA_LINK = 'dev:2:Бариста:b_' + INVITE, GUEST = 'dev:3:Анна', OTHER = 'dev:4:Чужой';
const store = memStore();
useStore(store);

async function call(action, who, body = {}, origin) {
  const r = await handler({ httpMethod: 'POST', headers: origin ? { Origin: origin } : {}, body: JSON.stringify({ action, initData: who, ...body }) });
  return { status: r.statusCode, ...JSON.parse(r.body) };
}

test.before(async () => {
  const card = await core.getCard(store, '3', 0);   // карта № 0001 с 8 печатями
  card.stamps = 8; await store.set('cards', '3', card);
  await store.set('invites', INVITE, { by: '1', at: Date.now(), exp: Date.now() + 3600000, used: '' });
});

test('сквозной сценарий из ТЗ', async () => {
  assert.equal((await call('me', 'garbage')).status, 401);
  assert.equal((await call('me', OWNER)).role, 'owner');
  const guest = await call('me', GUEST);
  assert.equal(guest.role, 'guest'); assert.equal(guest.card.stamps, 8);
  assert.equal((await call('scan', OTHER, { code: 'C16:xxxxxxxxxxxxxxxxxxxxxx' })).status, 403, 'гость не сканирует');

  // доступ бариста по одноразовой ссылке
  assert.equal((await call('me', BARISTA)).role, 'guest');
  assert.equal((await call('me', BARISTA_LINK)).role, 'barista');
  assert.equal((await call('me', 'dev:5:Второй:b_' + INVITE)).role, 'guest', 'ссылка одноразовая');

  // 1. при 8 печатях списать нельзя
  assert.equal((await call('qr', GUEST, { type: 'redeem', reward: 'small' })).status, 422);

  // 2. начисление +3, до подтверждения баланс прежний
  const earn = await call('qr', GUEST, { type: 'earn' });
  assert.equal(earn.ttl, 120);
  assert.equal((await call('scan', BARISTA, { code: earn.code })).op.type, 'earn');
  assert.equal((await call('me', GUEST)).card.stamps, 8);
  assert.equal((await call('confirm', BARISTA, { code: earn.code, amount: 3 })).result.balance, 11);

  // 3. гость видит событие +3 и баланс 11
  const g = await call('me', GUEST, { since: 0 });
  assert.equal(g.card.stamps, 11); assert.equal(g.events[0].amount, 3);

  // 4. подарок: остаётся 1, повторно списать нельзя
  const redeem = await call('qr', GUEST, { type: 'redeem', reward: 'small' });
  assert.equal((await call('confirm', BARISTA, { code: redeem.code })).result.balance, 1);
  assert.equal((await call('qr', GUEST, { type: 'redeem', reward: 'small' })).status, 422);

  // 5. повторное сканирование и «ОК» по использованному QR баланс не меняют
  assert.equal((await call('scan', BARISTA, { code: redeem.code })).status, 409);
  assert.equal((await call('confirm', BARISTA, { code: earn.code, amount: 50 })).repeat, true);
  assert.equal((await call('me', GUEST)).card.stamps, 1);

  // 6. сводка только владельцу; свой QR подтвердить нельзя
  const mine = await call('qr', GUEST, { type: 'earn' });
  assert.equal((await call('confirm', GUEST, { code: mine.code, amount: 5 })).status, 403);
  const st = await call('stats', OWNER);
  assert.equal(st.total.stamps, 3); assert.equal(st.total.small, 1);
  assert.equal((await call('stats', BARISTA)).status, 403);
});

test('CORS и служебные запросы', async () => {
  assert.equal((await handler({ httpMethod: 'GET' })).statusCode, 200);
  const pre = await handler({ httpMethod: 'OPTIONS', headers: { origin: 'https://app.example' } });
  assert.equal(pre.statusCode, 204); assert.equal(pre.headers['Access-Control-Allow-Origin'], 'https://app.example');
  assert.equal((await handler({ httpMethod: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })).statusCode, 403);
  assert.equal((await handler({ httpMethod: 'POST', queryStringParameters: { mode: 'webhook' }, headers: {}, body: '{}' })).statusCode, 403, 'без секрета webhook закрыт');
});

test('подпись initData проверяется', () => {
  delete process.env.DEV_AUTH;
  process.env.VVELCOM_BOT_TOKEN = 'vv_test';
  const crypto = require('node:crypto');
  const sign = (fields) => {
    const check = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update('vv_test').digest();
    return new URLSearchParams({ ...fields, hash: crypto.createHmac('sha256', key).update(check).digest('hex') }).toString();
  };
  const fields = { auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 42, username: 'ann' }) };
  assert.equal(verifyInitData(sign(fields)).userId, '42');
  assert.equal(verifyInitData(sign(fields).replace('ann', 'bob')), null);
  assert.equal(verifyInitData(sign({ ...fields, auth_date: '1000000000' })), null, 'просроченная подпись');
  process.env.DEV_AUTH = '1'; delete process.env.VVELCOM_BOT_TOKEN;
});

test('функция сама регистрирует webhook', async () => {
  process.env.VVELCOM_BOT_TOKEN = 'vv_test'; process.env.VVELCOM_WEBHOOK_SECRET = 'sec';
  const calls = [], realFetch = global.fetch;
  global.fetch = async (url, init) => {
    const method = url.split('/').pop();
    calls.push([method, init.body]);
    const result = method === 'getWebhookInfo' ? { url: '' } : method === 'getMe' ? { username: 'bot', owner_id: 1 } : true;
    return { ok: true, json: async () => ({ ok: true, result }) };
  };
  try {
    await handler({ httpMethod: 'GET' }, { functionId: 'abc123' });
    const set = calls.find(([m]) => m === 'setWebhook');
    assert.ok(set, 'setWebhook вызван');
    assert.deepEqual(JSON.parse(set[1]), { url: 'https://functions.yandexcloud.net/abc123?mode=webhook', secret_token: 'sec', allowed_updates: ['message', 'callback_query'] });
    const n = calls.length;
    const again = await handler({ httpMethod: 'GET' }, { functionId: 'abc123' });
    assert.equal(calls.length, n, 'после успеха больше не проверяет');
    assert.equal(JSON.parse(again.body).webhook, 'registered');
  } finally { global.fetch = realFetch; delete process.env.VVELCOM_BOT_TOKEN; delete process.env.VVELCOM_WEBHOOK_SECRET; }
});
