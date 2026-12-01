// Оплата подписки. Два режима:
//   demo     — без эквайринга, кнопка «Я оплатил» сразу засчитывает оплату (для проверки сценария);
//   yookassa — ЮKassa: платёж со страницей оплаты, статус бот проверяет сам (webhook не нужен).
// Другой эквайринг подключается так же: createPayment отдаёт ссылку на оплату, isPaid — оплачен ли платёж.

import { randomUUID } from 'node:crypto';

export function createPayments(env) {
  const provider = (env.PAYMENT_PROVIDER ?? 'demo').trim();
  if (provider === 'demo') return demoPayments();
  if (provider === 'yookassa') return yookassaPayments(env);
  throw new Error(`Неизвестный PAYMENT_PROVIDER: ${provider} (нужно demo или yookassa)`);
}

function demoPayments() {
  return {
    name: 'demo',
    async createPayment({ amount }) {
      return { id: `demo-${randomUUID()}`, url: null, amount };
    },
    async isPaid() {
      return true;
    },
  };
}

// https://yookassa.ru/developers/api — платёж с confirmation.type = redirect.
function yookassaPayments(env) {
  const shopId = env.YOOKASSA_SHOP_ID?.trim();
  const secretKey = env.YOOKASSA_SECRET_KEY?.trim();
  if (!shopId || !secretKey) throw new Error('Для ЮKassa укажите YOOKASSA_SHOP_ID и YOOKASSA_SECRET_KEY');
  const returnUrl = env.PAYMENT_RETURN_URL?.trim() || 'https://uvvel.com';
  const auth = `Basic ${Buffer.from(`${shopId}:${secretKey}`).toString('base64')}`;

  async function request(method, path, body) {
    const response = await fetch(`https://api.yookassa.ru/v3${path}`, {
      method,
      headers: {
        Authorization: auth,
        'Content-Type': 'application/json',
        ...(method === 'POST' ? { 'Idempotence-Key': randomUUID() } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(`ЮKassa: ${data.description ?? response.status}`);
    return data;
  }

  return {
    name: 'yookassa',
    async createPayment({ amount, description, userId }) {
      const payment = await request('POST', '/payments', {
        amount: { value: amount.toFixed(2), currency: 'RUB' },
        capture: true,
        confirmation: { type: 'redirect', return_url: returnUrl },
        description,
        metadata: { vvelcom_user_id: userId },
      });
      return { id: payment.id, url: payment.confirmation?.confirmation_url ?? null, amount };
    },
    async isPaid(paymentId) {
      const payment = await request('GET', `/payments/${encodeURIComponent(paymentId)}`);
      return payment.status === 'succeeded';
    },
  };
}
