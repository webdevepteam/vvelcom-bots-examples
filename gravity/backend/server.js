// Серверная часть Gravity Defied для мини-аппа VVelcom: принимает результаты заездов, ведёт рейтинг и
// готовит текст для «Поделиться в ленту / в чат». Без зависимостей, Node 18+.
//
// Env:
//   BOT_TOKEN        токен бота из @VVbotMother (проверка подписи initData и sendMessage)
//   BOT_API          адрес Bot API, по умолчанию https://apibots.vvelcom.online
//   BOT_USERNAME     необязательно: username бота без @ (иначе берётся из getMe)
//   SHORTLINK_BASE   по умолчанию https://uvvel.com (ссылка «Играть» в посте: …/@бот)
//   PORT             по умолчанию 8090
//   DATA_FILE        где хранить результаты, по умолчанию ./data/results.json
//   ALLOWED_ORIGIN   только если страница игры на другом домене, чем API (по умолчанию не нужен: всё под /gravity/)
//   MAX_AUTH_AGE_SEC сколько живёт подпись initData, по умолчанию 86400
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BOT_TOKEN = process.env.BOT_TOKEN || '';
const BOT_API = (process.env.BOT_API || 'https://apibots.vvelcom.online').replace(/\/$/, '');
const SHORTLINK_BASE = (process.env.SHORTLINK_BASE || 'https://uvvel.com').replace(/\/$/, '');
const PORT = Number(process.env.PORT || 8090);
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'results.json');
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '';
const MAX_AUTH_AGE = Number(process.env.MAX_AUTH_AGE_SEC || 86400);
let botUsername = (process.env.BOT_USERNAME || '').replace(/^@/, '');

if (!BOT_TOKEN) { console.error('BOT_TOKEN не задан'); process.exit(1); }

// Трасса — это уровень (0 Easy, 1 Medium, 2 Pro), номер трассы 0..9 и мотоцикл (лига 0..3).
const LEVELS = ['Easy', 'Medium', 'Pro'];
const LEAGUES = ['100cc', '175cc', '220cc', '325cc'];
const MIN_TIME = 8;      // с: быстрее ни одну трассу не проехать
const MAX_TIME = 3600;

// ---------- хранилище: { "<уровень>-<трасса>-<лига>": { "<userId>": {name,time,title,at} } } ----------
let db = {};
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { db = {}; }
let saving = false, dirty = false;
function persist() {
  dirty = true;
  if (saving) return;
  saving = true; dirty = false;
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFile(tmp, JSON.stringify(db), function (err) {
    if (!err) fs.renameSync(tmp, DATA_FILE);
    saving = false;
    if (dirty) persist();
  });
}

// ---------- проверка initData (как у Telegram, ключ из токена бота) ----------
function parseInitData(initData) {
  if (typeof initData !== 'string' || initData.length > 4096) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const check = Array.from(params.entries()).sort(function (a, b) { return a[0] < b[0] ? -1 : 1; })
    .map(function (kv) { return kv[0] + '=' + kv[1]; }).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(check).digest('hex');
  const a = Buffer.from(calc, 'hex'), b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const age = Date.now() / 1000 - Number(params.get('auth_date') || 0);
  if (!(age >= -60 && age <= MAX_AUTH_AGE)) return null;
  let user; try { user = JSON.parse(params.get('user') || ''); } catch (e) { return null; }
  if (!user || !user.id) return null;
  return { userId: String(user.id), name: user.username || user.first_name || 'Игрок' };
}

// ---------- трасса из запроса ----------
function parseTrack(body) {
  const level = Number(body.level), track = Number(body.track), league = Number(body.league);
  if (!Number.isInteger(level) || level < 0 || level >= LEVELS.length) return null;
  if (!Number.isInteger(track) || track < 0 || track > 9) return null;
  if (!Number.isInteger(league) || league < 0 || league >= LEAGUES.length) return null;
  return { key: level + '-' + track + '-' + league, level: level, track: track, league: league };
}
// Название трассы клиент присылает только для подписи: оставляем буквы, цифры и простые знаки.
function cleanTitle(t) {
  return typeof t === 'string' ? t.replace(/[^\p{L}\p{N} .'!-]/gu, '').trim().slice(0, 40) : '';
}

function board(key) {
  return Object.entries(db[key] || {}).map(function (e) { return { id: e[0], name: e[1].name, time: e[1].time, attempts: e[1].attempts || 0 }; })
    .sort(function (a, b) { return a.time - b.time; });
}
function top(key, myId) {
  const all = board(key);
  return {
    key: key, total: all.length,
    top: all.slice(0, 10).map(function (r, i) { return { rank: i + 1, name: r.name, time: r.time, attempts: r.attempts, me: r.id === myId }; }),
    rank: myId ? all.findIndex(function (r) { return r.id === myId; }) + 1 || null : null
  };
}
function fmt(t) { return t.toFixed(2); }
function triesText(n) { return n > 1 ? ' (с ' + n + '-й попытки)' : ' (с первой попытки)'; }
function cleanAttempts(a) { a = Number(a); return Number.isInteger(a) && a >= 1 && a <= 9999 ? a : 0; }
function shareText(name, tr, title, time, rank, attempts) {
  const link = botUsername ? SHORTLINK_BASE + '/@' + botUsername : '';
  return '🏍 ' + name + ' проехал «' + (title || 'трасса ' + (tr.track + 1)) + '» (' + LEVELS[tr.level] + ', ' + LEAGUES[tr.league] + ') за ' +
    fmt(time) + ' с' + (attempts ? triesText(attempts) : '') + (rank ? ' — место №' + rank : '') + ' в Gravity Defied!' +
    (link ? '\n[url=' + link + ']Играть[/url]' : '');
}

// ---------- Bot API ----------
async function botCall(method, body) {
  const res = await fetch(BOT_API + '/bot' + BOT_TOKEN + '/' + method, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {})
  });
  const data = await res.json().catch(function () { return {}; });
  if (!res.ok || data.ok === false) throw new Error(data.description || ('HTTP ' + res.status));
  return data.result;
}

// ---------- HTTP ----------
const lastHit = new Map();
function limited(uid) {
  const now = Date.now(), prev = lastHit.get(uid) || 0;
  lastHit.set(uid, now);
  if (lastHit.size > 5000) lastHit.clear();
  return now - prev < 700;
}
function send(res, code, obj) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (ALLOWED_ORIGIN) {
    headers['Access-Control-Allow-Origin'] = ALLOWED_ORIGIN;
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
  }
  res.writeHead(code, headers); res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(function (resolve, reject) {
    let size = 0, chunks = [];
    req.on('data', function (c) { size += c.length; if (size > 8192) { reject(new Error('big')); req.destroy(); } else chunks.push(c); });
    req.on('end', function () { try { resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async function (req, res) {
  try {
    if (req.method === 'OPTIONS') return send(res, 204, {});
    const url = req.url.split('?')[0];
    if (req.method === 'GET' && url === '/health') return send(res, 200, { ok: true });
    if (req.method !== 'POST') return send(res, 404, { error: 'not_found' });

    const body = await readBody(req);
    const me = parseInitData(body.initData);
    if (!me) return send(res, 401, { error: 'bad_init_data' });
    if (limited(me.userId)) return send(res, 429, { error: 'slow_down' });
    const tr = parseTrack(body);
    if (!tr) return send(res, 400, { error: 'bad_track' });

    // POST /result {initData, level, track, league, time (сек), title}: сохранить итог, вернуть место и текст поста
    if (url === '/result') {
      const time = Number(body.time);
      if (!isFinite(time) || time < MIN_TIME || time > MAX_TIME) return send(res, 422, { error: 'implausible_time' });
      const rows = db[tr.key] = db[tr.key] || {};
      const prev = rows[me.userId];
      const improved = !prev || time < prev.time;
      const title = cleanTitle(body.title) || (prev && prev.title) || '';
      const attempts = cleanAttempts(body.attempts);
      if (improved || prev.name !== me.name) {
        rows[me.userId] = { name: me.name, time: improved ? time : prev.time, attempts: improved ? attempts : (prev.attempts || 0), title: title, at: Date.now() };
        persist();
      }
      const best = rows[me.userId].time, t = top(tr.key, me.userId);
      return send(res, 200, { key: tr.key, time: time, best: best, newRecord: improved, rank: t.rank, total: t.total,
        top: t.top, shareText: shareText(me.name, tr, title, best, t.rank, rows[me.userId].attempts) });
    }

    // POST /top: рейтинг трассы
    if (url === '/top') return send(res, 200, top(tr.key, me.userId));

    // POST /top-chat {initData, level, track, league, title}: бот присылает в чат топ-10 этой трассы и мотоцикла
    // (кнопка «Highscore» в меню игры).
    if (url === '/top-chat') {
      const t = top(tr.key, me.userId);
      const entries = Object.values(db[tr.key] || {});
      const title = cleanTitle(body.title) || (entries[0] && entries[0].title) || 'трасса ' + (tr.track + 1);
      const lines = t.top.map(function (r) { return r.rank + '. ' + r.name + ' — ' + fmt(r.time) + ' с' + (r.attempts ? triesText(r.attempts) : '') + (r.me ? ' (ты)' : ''); });
      let text = '🏆 Топ-10 «' + title + '» (' + LEVELS[tr.level] + ', ' + LEAGUES[tr.league] + ')\n' +
        (lines.length ? lines.join('\n') : 'Пока никто не проехал эту трассу — стань первым!');
      if (t.rank && t.rank > 10) text += '\n…\nТы: №' + t.rank + ' — ' + fmt(db[tr.key][me.userId].time) + ' с' + (db[tr.key][me.userId].attempts ? triesText(db[tr.key][me.userId].attempts) : '');
      else if (!t.rank && lines.length) text += '\n\nТы эту трассу ещё не проехал.';
      try { await botCall('sendMessage', { chat_id: me.userId, text: text }); }
      catch (e) { return send(res, 502, { error: 'bot_failed', message: String(e.message || e) }); }
      return send(res, 200, { ok: true });
    }

    // POST /card: бот присылает карточку с кнопками «в ленту» / «в чат».
    // Бот сам ничего не публикует: пост уходит только после нажатия и согласия человека.
    if (url === '/card') {
      const mine = (db[tr.key] || {})[me.userId];
      if (!mine) return send(res, 404, { error: 'no_result' });
      const t = top(tr.key, me.userId);
      const text = shareText(me.name, tr, mine.title, mine.time, t.rank, mine.attempts);
      // В чат приходит тот же текст, что уйдёт в ленту (без bb-ссылки «Играть»), и кнопки поделиться.
      const card = text.split('\n[url=')[0];
      try {
        await botCall('sendMessage', {
          chat_id: me.userId,
          text: card + '\n\n⬇️ Нажми, чтобы поделиться',
          reply_markup: { inline_keyboard: [[
            { text: '📣 В ленту', share_to_feed: { text: text } },
            { text: '💬 В чат', share_to_chat: { text: text } }
          ]] }
        });
      } catch (e) { return send(res, 502, { error: 'bot_failed', message: String(e.message || e) }); }
      return send(res, 200, { ok: true });
    }
    send(res, 404, { error: 'not_found' });
  } catch (e) {
    send(res, 400, { error: 'bad_request' });
  }
});

(async function () {
  if (!botUsername) {
    try { botUsername = (await botCall('getMe')).username || ''; } catch (e) { console.warn('getMe не ответил, ссылки без @бота:', e.message); }
  }
  server.listen(PORT, function () { console.log('gravity-server на :' + PORT + ', бот @' + (botUsername || '?')); });
})();
