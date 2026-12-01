// Платная подписка на закрытый канал: оплата через свой эквайринг, ссылка-приглашение,
// одобрение заявок тех, кто оплатил, и удаление из канала, когда подписка закончилась.
// Без сторонних библиотек, Node.js 20.6+.

import { readFile, writeFile, rename } from 'node:fs/promises';
import { createPayments } from './payments.mjs';

const token = process.env.VVELCOM_BOT_TOKEN?.trim();
const channelParam = process.env.CHANNEL_ID?.trim();
if (!token) throw new Error('Укажите VVELCOM_BOT_TOKEN в файле .env');
if (!channelParam) throw new Error('Укажите CHANNEL_ID (id канала или @ник) в файле .env');

const PRICE = Number(process.env.PRICE_RUB ?? 490);
const PERIOD_DAYS = Number(process.env.PERIOD_DAYS ?? 30);
const REMIND_DAYS = Number(process.env.REMIND_DAYS ?? 3);
const DATA_FILE = process.env.DATA_FILE?.trim() || './subscriptions.json';
const DAY = 24 * 60 * 60 * 1000;

const payments = createPayments(process.env);
const api = `https://apibots.vvelcom.online/bot${token}`;

async function call(method, payload = {}) {
  const response = await fetch(`${api}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  if (!response.ok || !data.ok) {
    const error = new Error(data.description ?? `HTTP ${response.status}`);
    error.code = data.code;
    throw error;
  }
  return data.result;
}

// --- хранилище: один JSON-файл (для production — база данных) ---------------------------------------

let db = { offset: 0, users: {} };
try {
  db = JSON.parse(await readFile(DATA_FILE, 'utf8'));
} catch {
  // Первый запуск.
}

async function save() {
  // Через временный файл, чтобы не потерять данные, если процесс остановят посреди записи.
  await writeFile(`${DATA_FILE}.tmp`, JSON.stringify(db, null, 2));
  await rename(`${DATA_FILE}.tmp`, DATA_FILE);
}

function userRecord(userId) {
  db.users[userId] ??= { paidUntil: 0, pendingPaymentId: null, reminded: false, firstName: '' };
  return db.users[userId];
}

const isActive = (record) => record.paidUntil > Date.now();
const formatDate = (ms) => new Date(ms).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });

// --- запуск ------------------------------------------------------------------------------------------

const me = await call('getMe');
const channel = await call('getChat', { chat_id: channelParam });
const channelId = channel.id;
const channelTitle = channel.title ?? 'канал';

// Заявки на вступление должны быть включены: тогда по ссылке человек не входит сразу, а ждёт решения бота.
try {
  await call('setChatSettings', { chat_id: channelId, join_requests_enabled: true });
} catch (error) {
  console.warn(`Не включил заявки на вступление (${error.message}). Включите их в настройках канала или дайте боту право «Изменение информации о канале».`);
}

let inviteLink = (await call('getChatInviteLink', { chat_id: channelId })).invite_link;
console.log(`Бот @${me.username} запущен. Канал «${channelTitle}», оплата: ${payments.name}.`);

// --- сценарий ----------------------------------------------------------------------------------------

const payKeyboard = {
  inline_keyboard: [[{ text: `💳 Оплатить — ${PRICE} ₽ за ${PERIOD_DAYS} дней`, callback_data: 'pay' }]],
};

async function sendStart(chatId, record) {
  if (isActive(record)) {
    return call('sendMessage', {
      chat_id: chatId,
      text: `Подписка на «${channelTitle}» действует до ${formatDate(record.paidUntil)}.\nПродлить можно заранее — срок прибавится.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: '📣 Вступить в канал', url: inviteLink }],
          [{ text: `💳 Продлить — ${PRICE} ₽`, callback_data: 'pay' }],
        ],
      },
    });
  }
  return call('sendMessage', {
    chat_id: chatId,
    text: `«${channelTitle}» — закрытый канал по подписке.\n\nОплатите доступ, и бот пришлёт ссылку. По ней подайте заявку — бот одобрит её сам.`,
    reply_markup: payKeyboard,
  });
}

async function startPayment(userId, chatId) {
  const record = userRecord(userId);
  const payment = await payments.createPayment({
    amount: PRICE,
    description: `Подписка на «${channelTitle}», ${PERIOD_DAYS} дней`,
    userId,
  });
  record.pendingPaymentId = payment.id;
  await save();
  const buttons = [];
  if (payment.url) buttons.push([{ text: '💳 Перейти к оплате', url: payment.url }]);
  buttons.push([{ text: payment.url ? '✅ Я оплатил — проверить' : '✅ Я оплатил (демо)', callback_data: 'check' }]);
  await call('sendMessage', {
    chat_id: chatId,
    text: payment.url
      ? `Сумма: ${PRICE} ₽. После оплаты вернитесь сюда и нажмите «Я оплатил».`
      : 'Демо-режим: настоящей оплаты нет, кнопка ниже сразу засчитает её.',
    reply_markup: { inline_keyboard: buttons },
  });
}

// Проверяет ожидающий платёж; при успехе продлевает подписку. Возвращает, оплачено ли.
async function confirmPayment(userId) {
  const record = userRecord(userId);
  if (!record.pendingPaymentId) return false;
  if (!(await payments.isPaid(record.pendingPaymentId))) return false;
  record.paidUntil = Math.max(record.paidUntil, Date.now()) + PERIOD_DAYS * DAY;
  record.pendingPaymentId = null;
  record.reminded = false;
  await save();
  return true;
}

async function onCallback(query) {
  const userId = query.from.id;
  const chatId = query.message?.chat.id ?? userId;
  userRecord(userId).firstName = query.from.first_name;
  if (query.data === 'pay') {
    await call('answerCallbackQuery', { callback_query_id: query.id });
    return startPayment(userId, chatId);
  }
  if (query.data === 'check') {
    if (!(await confirmPayment(userId))) {
      return call('answerCallbackQuery', { callback_query_id: query.id, text: 'Оплата ещё не пришла. Попробуйте через минуту.', show_alert: true });
    }
    await call('answerCallbackQuery', { callback_query_id: query.id, text: 'Оплата получена!' });
    const record = userRecord(userId);
    return call('sendMessage', {
      chat_id: chatId,
      text: `Готово, подписка до ${formatDate(record.paidUntil)}.\nНажмите кнопку и подайте заявку — бот одобрит её автоматически.`,
      reply_markup: { inline_keyboard: [[{ text: '📣 Вступить в канал', url: inviteLink }]] },
    });
  }
  return call('answerCallbackQuery', { callback_query_id: query.id });
}

// Заявка на вступление: оплатил — одобряем, нет — отклоняем и подсказываем, как оплатить.
async function onJoinRequest(request) {
  if (request.chat.id !== channelId) return;
  const userId = request.from.id;
  const record = userRecord(userId);
  record.firstName = request.from.first_name;
  // Человек мог оплатить, но не нажать «Я оплатил» — проверим платёж сами.
  if (!isActive(record)) await confirmPayment(userId);

  if (isActive(record)) {
    await call('approveChatJoinRequest', { chat_id: channelId, user_id: userId });
    console.log(`Одобрил заявку ${request.from.first_name} (до ${formatDate(record.paidUntil)})`);
    await notify(userId, `Добро пожаловать в «${channelTitle}»! Подписка до ${formatDate(record.paidUntil)}.`);
    return;
  }
  await call('declineChatJoinRequest', { chat_id: channelId, user_id: userId });
  console.log(`Отклонил заявку ${request.from.first_name}: нет оплаты`);
  // Написать можно, только если человек уже запускал бота (тогда в заявке есть user_chat_id).
  if (request.user_chat_id) {
    await call('sendMessage', {
      chat_id: request.user_chat_id,
      text: `Чтобы вступить в «${channelTitle}», оплатите подписку и подайте заявку снова.`,
      reply_markup: payKeyboard,
    });
  }
}

async function notify(userId, text, replyMarkup) {
  try {
    await call('sendMessage', { chat_id: userId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
  } catch (error) {
    console.error(`Не написал ${userId}: ${error.message}`);
  }
}

async function onMessage(message) {
  if (message.chat.type !== 'private' || !message.text) return;
  const userId = message.from.id;
  userRecord(userId).firstName = message.from.first_name;
  const command = message.text.trim().split(/\s+/)[0];
  if (command === '/status') {
    const record = userRecord(userId);
    return call('sendMessage', {
      chat_id: message.chat.id,
      text: isActive(record) ? `Подписка действует до ${formatDate(record.paidUntil)}.` : 'Подписки нет.',
    });
  }
  if (command === '/newlink' && userId === me.owner_id) {
    // Владелец бота: выпустить новую ссылку (старая перестанет работать — например, если её выложили в открытый доступ).
    inviteLink = await call('exportChatInviteLink', { chat_id: channelId });
    return call('sendMessage', { chat_id: message.chat.id, text: `Новая ссылка: ${inviteLink}` });
  }
  return sendStart(message.chat.id, userRecord(userId));
}

// --- продление и окончание подписки ------------------------------------------------------------------

async function checkSubscriptions() {
  const now = Date.now();
  for (const [userId, record] of Object.entries(db.users)) {
    if (!record.paidUntil) continue;
    if (record.paidUntil <= now) {
      // Срок вышел: убираем из канала. Чёрного списка нет — после оплаты человек вступит снова.
      try {
        await call('banChatMember', { chat_id: channelId, user_id: userId });
        console.log(`Подписка ${record.firstName || userId} закончилась — удалён из канала`);
      } catch (error) {
        // Человека уже нет в канале (вышел сам или не вступал) — это не ошибка.
        if (!/not a member/i.test(error.message)) console.error(`Не удалил ${userId}: ${error.message}`);
      }
      record.paidUntil = 0;
      record.reminded = false;
      await save();
      await notify(userId, `Подписка на «${channelTitle}» закончилась. Продлите её, чтобы вернуться.`, payKeyboard);
    } else if (!record.reminded && record.paidUntil - now < REMIND_DAYS * DAY) {
      record.reminded = true;
      await save();
      await notify(userId, `Подписка на «${channelTitle}» заканчивается ${formatDate(record.paidUntil)}. Продлите заранее — срок прибавится.`, payKeyboard);
    }
  }
}

// Заявки, поданные, пока бот был выключен.
async function processPendingRequests() {
  const requests = await call('getChatJoinRequests', { chat_id: channelId });
  for (const request of requests) {
    await onJoinRequest({ chat: { id: channelId }, from: request.from });
  }
}

// --- цикл getUpdates ---------------------------------------------------------------------------------

await processPendingRequests().catch((error) => console.error(`Заявки: ${error.message}`));
await checkSubscriptions().catch((error) => console.error(`Подписки: ${error.message}`));
setInterval(() => checkSubscriptions().catch((error) => console.error(`Подписки: ${error.message}`)), 10 * 60 * 1000);

for (;;) {
  try {
    const updates = await call('getUpdates', {
      offset: db.offset,
      timeout: 30,
      allowed_updates: ['message', 'callback_query', 'chat_join_request'],
    });
    for (const update of updates) {
      db.offset = update.update_id + 1;
      try {
        if (update.message) await onMessage(update.message);
        else if (update.callback_query) await onCallback(update.callback_query);
        else if (update.chat_join_request) await onJoinRequest(update.chat_join_request);
      } catch (error) {
        console.error(`Update ${update.update_id}: ${error.message}`);
      }
    }
    if (updates.length) await save();
  } catch (error) {
    console.error(`getUpdates: ${error.message}`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}
