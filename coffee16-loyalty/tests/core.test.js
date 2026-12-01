'use strict';
const test = require('node:test');
const assert = require('node:assert');
const core = require('../cloud-function/core');
const { memStore } = require('../cloud-function/store');

const TTL = core.QR_TTL_MS;
async function guestWith(s, id, stamps) { const c = await core.getCard(s, id, 0); c.stamps = stamps; await s.set('cards', id, c); }

test('QR живёт 2 минуты', () => assert.equal(TTL, 120000));

test('сценарий из ТЗ: 8 → +3 → 11 → маленький кофе → 1', async () => {
  const s = memStore(); await guestWith(s, 'g', 8);
  assert.equal((await core.issueQr(s, 'g', 'redeem', 'small', 1)).error, 'insufficient');

  const earn = await core.issueQr(s, 'g', 'earn', '', 1);
  const seen = await core.inspectQr(s, earn.code, 'b', 2);
  assert.equal(seen.op.type, 'earn');
  assert.equal((await s.get('cards', 'g')).stamps, 8, 'просмотр не меняет баланс');
  const done = await core.confirmQr(s, earn.code, 'b', 3, 3);
  assert.equal(done.result.balance, 11); assert.equal(done.result.amount, 3);

  const redeem = await core.issueQr(s, 'g', 'redeem', 'small', 4);
  const done2 = await core.confirmQr(s, redeem.code, 'b', undefined, 5);
  assert.equal(done2.result.balance, 1); assert.equal(done2.result.cost, 10);
  assert.equal((await core.issueQr(s, 'g', 'redeem', 'small', 6)).error, 'insufficient');
});

test('один QR срабатывает один раз', async () => {
  const s = memStore(); await guestWith(s, 'g', 0);
  const q = await core.issueQr(s, 'g', 'earn', '', 1);
  assert.equal((await core.confirmQr(s, q.code, 'b', 2, 2)).result.balance, 2);
  const again = await core.confirmQr(s, q.code, 'b', 5, 3);
  assert.equal(again.repeat, true); assert.equal((await s.get('cards', 'g')).stamps, 2);
  assert.equal((await core.inspectQr(s, q.code, 'b', 4)).error, 'used');
});

test('срок 2 минуты, свой QR, чужой код, количество', async () => {
  const s = memStore(); await guestWith(s, 'g', 0);
  const q = await core.issueQr(s, 'g', 'earn', '', 0);
  assert.equal((await core.confirmQr(s, q.code, 'b', 1, TTL + 1)).error, 'expired');
  assert.equal((await core.confirmQr(s, 'C16:nopenopenopenopenopeno', 'b', 1, 1)).error, 'bad_code');
  const q2 = await core.issueQr(s, 'g', 'earn', '', 10);
  assert.equal((await core.confirmQr(s, q2.code, 'g', 1, 11)).error, 'self_operation');
  for (const bad of [0, -1, 1.5, 'x', 101, null]) assert.equal((await core.confirmQr(s, q2.code, 'b', bad, 12)).error, 'bad_amount');
  assert.equal((await s.get('cards', 'g')).stamps, 0);
});

test('после успешного скана есть время дочитать и подтвердить, но не бесконечно', async () => {
  const s = memStore(); await guestWith(s, 'g', 0);
  const q = await core.issueQr(s, 'g', 'earn', '', 0);
  assert.ok((await core.inspectQr(s, q.code, 'b', TTL - 1000)).ok);
  assert.equal((await core.confirmQr(s, q.code, 'b', 2, TTL + 60000)).result.balance, 2);
  const late = await core.issueQr(s, 'g', 'earn', '', 1000000);
  await core.inspectQr(s, late.code, 'b', 1000000 + TTL - 1000);
  assert.equal((await core.confirmQr(s, late.code, 'b', 2, 1000000 + TTL + 200000)).error, 'expired');
});

test('новый QR отменяет прежний; баланс проверяется при подтверждении', async () => {
  const s = memStore(); await guestWith(s, 'g', 20);
  const a = await core.issueQr(s, 'g', 'earn', '', 1), b = await core.issueQr(s, 'g', 'earn', '', 2);
  assert.equal((await core.inspectQr(s, a.code, 'b', 3)).error, 'bad_code');
  assert.ok((await core.inspectQr(s, b.code, 'b', 3)).ok);
  const big = await core.issueQr(s, 'g', 'redeem', 'large', 4);
  const c = await s.get('cards', 'g'); c.stamps = 5; await s.set('cards', 'g', c);
  assert.equal((await core.confirmQr(s, big.code, 'b', 0, 5)).error, 'insufficient');
  assert.equal((await s.get('cards', 'g')).stamps, 5);
});

test('события гостя, сводка и приглашения', async () => {
  const s = memStore(); await guestWith(s, 'g', 0);
  const t = Date.now();
  await core.confirmQr(s, (await core.issueQr(s, 'g', 'earn', '', t)).code, 'b', 25, t);
  await core.confirmQr(s, (await core.issueQr(s, 'g', 'redeem', 'large', t)).code, 'b', 0, t);
  assert.deepEqual((await s.get('cards', 'g')).events.map((e) => e.seq), [1, 2]);
  const st = await core.stats(s, t);
  assert.equal(st.total.stamps, 25); assert.equal(st.today.large, 1); assert.equal(st.guests, 1); assert.equal(st.stampsOnHand, 5);

  const tok = await core.createInvite(s, 'owner', t);
  assert.equal(await core.redeemInvite(s, tok, { userId: '7', firstName: 'Пользователь' }, t + 1), true);
  assert.equal(await core.redeemInvite(s, tok, { userId: '8' }, t + 2), false, 'одноразовая');
  assert.equal(await core.redeemInvite(s, await core.createInvite(s, 'owner', t), { userId: '9' }, t + 90000000), false, 'срок 24 часа');
  assert.equal((await s.get('baristas', '7')).name, 'ID 7');
});
