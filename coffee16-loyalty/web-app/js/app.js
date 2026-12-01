(() => {
  'use strict';
  const sdk = window.VVelcom?.WebApp || window.Telegram?.WebApp || null;
  const params = new URLSearchParams(location.search);
  // Отладка без мессенджера (работает, только если сервер запущен с DEV_AUTH=1): ?dev=<id>
  const initData = sdk?.initData || (params.get('dev') ? `dev:${params.get('dev')}:${params.get('name') || 'Гость'}` : '');
  const SEQ_KEY = 'coffee16-seq';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

  let me = null;            // ответ /api/me: role, card, config, seq
  let seq = readSeq();
  let lastAdded = 0;
  let qr = null;            // активный QR гостя: { code, exp, type, reward }
  let qrTimer = 0;
  let pollTimer = 0;
  let selectedAmount = 1;
  let scanned = null;       // результат /api/scan: { code, op, guest }
  let cameraStream = null;
  let scanLoop = 0;
  let scanBusy = false;
  let lastCode = '';
  let lastCodeAt = 0;

  const clientScene = $('#clientScene');
  const baristaScene = $('#baristaScene');

  // ---------- сеть ----------
  let backendUrl = '';
  async function loadConfig() {
    try { backendUrl = (await (await fetch('config.json', { cache: 'no-store' })).json()).backendUrl || ''; } catch { backendUrl = ''; }
  }
  // Функция Яндекса одна на все запросы, поэтому действие передаётся в теле: '/qr/cancel' → 'qr_cancel'.
  async function api(path, body = {}) {
    let res;
    try {
      if (!backendUrl) throw new Error('no backend');
      res = await fetch(backendUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, action: path.slice(1).replace('/', '_'), initData }) });
    } catch (e) { return { ok: false, status: 0, data: { error: 'network', detail: String(e?.message || e) } }; }
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }
  function readSeq() { const v = localStorage.getItem(SEQ_KEY); return v === null ? null : Number(v); }
  function saveSeq(v) { seq = v; localStorage.setItem(SEQ_KEY, String(v)); }

  // ---------- вспомогательное ----------
  const stampWord = n => { const a = n % 10, b = n % 100; return a === 1 && b !== 11 ? 'печать' : a >= 2 && a <= 4 && !(b >= 12 && b <= 14) ? 'печати' : 'печатей'; };
  const isStaff = () => me && (me.role === 'barista' || me.role === 'owner');
  const costs = () => me?.config?.rewards || { small: { cost: 10, title: 'Маленький кофе' }, large: { cost: 20, title: 'Большой кофе' } };
  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove('show'), 2800);
  }
  function haptic(kind) { try { sdk?.HapticFeedback?.notificationOccurred(kind); } catch { /* не критично */ } }
  const show = (el, on) => { el.hidden = !on; };

  const ERRORS = {
    network: 'Нет связи с сервером. Попробуйте ещё раз.',
    bad_init_data: 'Откройте приложение из VVelcom заново.',
    slow_down: 'Слишком часто. Подождите секунду.',
    not_barista: 'У вас нет доступа бариста.',
    bad_code: 'Это не QR Кофейни №16 или он уже заменён новым.',
    expired: 'Срок действия QR истёк. Пусть гость откроет QR заново.',
    used: 'Этот QR уже использован.',
    self_operation: 'Нельзя подтверждать операции по своей карте.',
    insufficient: 'Печатей уже не хватает для этого подарка.',
    bad_amount: 'Количество — целое число от 1 до 100.'
  };
  const errorText = data => ERRORS[data?.error] || 'Что-то пошло не так. Попробуйте ещё раз.';

  // ---------- карта гостя ----------
  let rendered = -1;
  function drawCups(stamps, fresh, stagger) {
    [['#rowSmall', 0, 'badge10'], ['#rowLarge', 10, 'badge20']].forEach(([sel, base, badge]) => {
      const row = $(sel);
      row.innerHTML = '';
      for (let k = 1; k <= 10; k += 1) {
        const i = base + k, el = document.createElement('span');
        const on = i <= stamps, isNew = on && i > stamps - fresh;
        el.className = `cs-cup ${on ? 'cup-on' : k === 10 ? badge : 'cup-off'}${isNew ? ' new' : ''}`;
        el.style.left = `calc(var(--u) * ${(k === 10 ? 631 : 79 + (k - 1) * 60.9) - 33})`;
        if (isNew) el.style.animationDelay = `${stagger ? (i - 1) * 70 : (i - (stamps - fresh) - 1) * 120}ms`;
        row.append(el);
      }
    });
  }

  function countUp(target) {
    const els = $$('[data-stamps]');
    if (!target) { els.forEach(el => { el.textContent = 0; }); return; }
    const step = Math.min(70, 1100 / target);
    let n = 0;
    const tick = () => {
      n += 1;
      els.forEach(el => { el.textContent = n; });
      if (n < target) setTimeout(tick, step);
    };
    tick();
  }

  // пустая карточка до загрузки: серые чашки и 0
  function skeleton() {
    $$('[data-stamps]').forEach(el => { el.textContent = 0; });
    drawCups(0, 0, false);
  }

  function renderCard() {
    const stamps = me.card.stamps, c = costs();
    if (rendered === stamps && !lastAdded) return;
    const first = rendered === -1;
    rendered = stamps;
    $('#cardNumber').textContent = '№ ' + me.card.number;
    if (first) countUp(stamps);
    else $$('[data-stamps]').forEach(el => { el.textContent = stamps; });
    const small = stamps >= c.small.cost, large = stamps >= c.large.cost;
    const gifts = large ? 2 : small ? 1 : 0;
    $('#giftTitle').textContent = gifts ? 'Подарок' : 'Подарков';
    $('#giftCount').textContent = gifts ? (gifts === 2 ? '2 доступны' : 'доступен') : 'нет';
    $('#giftSummary').classList.toggle('available', small);
    $('#redeemButton').disabled = !small;
    $('#earnButton').disabled = false;
    drawCups(stamps, first ? stamps : Math.min(lastAdded, stamps), first);
    lastAdded = 0;
  }

  async function refresh() {
    const { ok, status, data } = await api('/me', { since: seq });
    if (!ok) { if (!me) fatal({ ...data, status }); return false; }
    const first = !me;
    me = data;
    if (data.joinedAsBarista) toast('Вам выдан доступ бариста');
    setupModes(first);
    const events = data.events || [];
    if (seq === null || data.seq < seq) saveSeq(data.seq);       // первый запуск: без воспроизведения старого
    else if (events.length) { saveSeq(data.seq); playEvents(events); }
    renderCard();
    return true;
  }

  function fatal(data) {
    $$('.scene').forEach(s => s.classList.remove('active'));
    $('#splashScene').hidden = false;
    $('#splashScene').classList.add('active');
    $('#splashTitle').textContent = initData ? 'Не удалось открыть' : 'Откройте из VVelcom';
    $('#splashDetail').textContent = initData && data?.detail ? `Подробности: ${data.detail} · ${backendUrl || 'config.json не загрузился'}` : '';
    $('#splashText').textContent = initData ? errorText(data) : 'Бонусная карта работает внутри мессенджера: откройте её кнопкой в чате с ботом.';
  }

  function playEvents(events) {
    const last = events[events.length - 1];
    const earned = events.filter(e => e.type === 'earn').reduce((n, e) => n + e.amount, 0);
    if (earned) lastAdded = earned;
    closeModal($('#qrModal'));
    showResult(last, earned);
  }

  function showResult(ev, earned) {
    const n = earned || (ev.type === 'earn' ? ev.amount : 0);
    const c = costs(), bal = ev.balance;
    if (n) {
      $('#resultTitle').textContent = `Начислено ${n} ${stampWord(n)}`;
      $('#resultText').textContent = 'Новый баланс';
    } else {
      $('#resultTitle').textContent = `${ev.title} выдан`;
      $('#resultText').textContent = `Списано ${ev.cost} ${stampWord(ev.cost)} · новый баланс`;
    }
    $('#resultBalance').textContent = bal;
    const fresh = Math.min(n, bal);
    [['#resultRow1', 0, 'badge10'], ['#resultRow2', 10, 'badge20']].forEach(([sel, base, badge]) => {
      const row = $(sel);
      row.innerHTML = '';
      for (let k = 1; k <= 10; k += 1) {
        const i = base + k, el = document.createElement('span');
        const on = i <= bal, isNew = i > bal - fresh && on;
        el.className = `${on ? 'cup-on' : k === 10 ? badge : 'cup-off'}${isNew ? ' new' : ''}`;
        if (isNew) el.style.animationDelay = `${400 + (i - (bal - fresh) - 1) * 140}ms`;
        row.append(el);
      }
    });
    const left = bal < c.small.cost ? c.small.cost - bal : bal < c.large.cost ? c.large.cost - bal : 0;
    $('#resultHint').textContent = bal < c.small.cost ? `До маленького кофе ещё ${left} ${stampWord(left)}`
      : bal < c.large.cost ? `Маленький кофе уже можно получить · до большого ещё ${left}` : 'Можно получить большой кофе';
    show($('#resultModal'), true);
    haptic('success');
  }

  // ---------- QR гостя ----------
  function drawQr(text) {
    const q = window.qrcode(0, 'H');
    q.addData(text);
    q.make();
    const n = q.getModuleCount(), quiet = 2;
    let path = '';
    for (let y = 0; y < n; y += 1) for (let x = 0; x < n; x += 1) if (q.isDark(y, x)) path += `M${x + quiet} ${y + quiet}h1v1h-1z`;
    const size = n + quiet * 2;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR-код"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#102220"/></svg>`;
  }

  async function openQr(type, reward = '') {
    const { ok, data } = await api('/qr', { type, reward });
    if (!ok) {
      toast(data.error === 'insufficient' ? 'Печатей пока не хватает для подарка' : errorText(data));
      if (data.error === 'insufficient') refresh();
      return;
    }
    qr = { ...data, until: Date.now() + data.ttl * 1000 };   // срок считаем по времени, оставшемуся на сервере: часы телефона могут врать
    const redeem = type === 'redeem';
    $('#qrTitle').textContent = redeem ? 'QR для списания' : 'QR для начисления';
    $('#qrReward').hidden = !redeem;
    if (redeem) $('#qrRewardName').textContent = costs()[reward].title;
    $('#qrNote').textContent = redeem ? 'Покажите этот QR бариста для получения подарка' : 'Покажите этот QR бариста для начисления печатей';
    $('#qrCaption').textContent = redeem ? `Спишется ${costs()[reward].cost} ${stampWord(costs()[reward].cost)} · карта № ${me.card.number}` : 'Карта № ' + me.card.number;
    $('#qrCode').innerHTML = drawQr(data.code);
    show($('#qrModal'), true);
    startQrTimer();
    startPolling(1500);
  }
  function startQrTimer() {
    clearInterval(qrTimer);
    const tick = () => {
      if (!qr) return;
      const left = Math.max(0, Math.round((qr.until - Date.now()) / 1000));
      $('#qrTimer').textContent = left ? `Действует ещё ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Обновляем QR…';
      if (!left) { clearInterval(qrTimer); openQr(qr.type, qr.reward); }
    };
    tick();
    qrTimer = setInterval(tick, 1000);
  }
  function closeModal(modal) {
    if (modal.hidden) return;
    show(modal, false);
    if (modal.id === 'qrModal' && qr) {
      clearInterval(qrTimer);
      api('/qr/cancel', { code: qr.code });
      qr = null;
      startPolling(5000);
    }
  }
  function startPolling(ms) {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (!document.hidden && clientScene.classList.contains('active')) refresh(); }, ms);
  }

  // ---------- режимы ----------
  function setupModes(first) {
    if (first) {
      const wantScan = params.get('mode') === 'scan' || /^b_/.test(sdk?.initDataUnsafe?.start_param || '');
      if (wantScan && isStaff()) switchMode('barista');
      else if (wantScan) toast('Сканер доступен только бариста');
    }
    if (!isStaff() && baristaScene.classList.contains('active')) switchMode('client');
  }
  function switchMode(mode) {
    const client = mode === 'client';
    clientScene.classList.toggle('active', client);
    baristaScene.classList.toggle('active', !client);
    if (client) { stopCamera(); refresh(); } else resetScanner();
  }

  // ---------- сканер бариста ----------
  function setScanError(text) {
    $('#scanError').textContent = text || '';
    show($('#scanError'), Boolean(text));
  }
  function showPanel(name) {
    show($('#scanView'), name === 'scan');
    show($('#operationView'), name === 'operation');
    show($('#doneView'), name === 'done');
  }
  function resetScanner() {
    scanned = null;
    showPanel('scan');
    setScanError('');
    startCamera();
  }
  async function startCamera() {
    if (cameraStream) return;
    show($('#cameraButton'), false);
    if (!navigator.mediaDevices?.getUserMedia) { setScanError('Камера недоступна здесь. Введите код вручную.'); show($('#cameraButton'), false); return; }
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 } }, audio: false });
      const video = $('#cameraPreview');
      video.srcObject = cameraStream;
      await video.play();
      $('#scannerSymbol').hidden = true;
      scanLoop = setInterval(scanFrame, 160);
    } catch {
      cameraStream = null;
      setScanError('Нет доступа к камере. Разрешите её в настройках или введите код вручную.');
      show($('#cameraButton'), true);
    }
  }
  function stopCamera() {
    clearInterval(scanLoop);
    cameraStream?.getTracks().forEach(track => track.stop());
    cameraStream = null;
    const video = $('#cameraPreview');
    video.srcObject = null;
    $('#scannerSymbol').hidden = false;
  }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  function scanFrame() {
    const video = $('#cameraPreview');
    if (scanBusy || !video.videoWidth) return;
    const scale = Math.min(1, 640 / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const found = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
    if (found?.data) onCode(found.data.trim());
  }
  async function onCode(code) {
    const now = Date.now();
    if (scanBusy || (code === lastCode && now - lastCodeAt < 4000)) return;
    lastCode = code; lastCodeAt = now;
    if (!/^C16:[A-Za-z0-9_-]{22}$/.test(code)) { setScanError('Это не QR Кофейни №16.'); return; }
    scanBusy = true;
    setScanError('');
    const { ok, data } = await api('/scan', { code });
    scanBusy = false;
    if (!ok) { haptic('error'); setScanError(errorText(data)); return; }
    haptic('success');
    scanned = { code, op: data.op, guest: data.guest };
    stopCamera();
    openOperation();
  }

  function openOperation() {
    const { op, guest } = scanned;
    showPanel('operation');
    $('#guestNumber').textContent = guest.number;
    $('#guestStamps').textContent = guest.stamps;
    $('#guestStampWord').textContent = stampWord(guest.stamps);
    show($('#earnOperation'), op.type === 'earn');
    show($('#redeemOperation'), op.type === 'redeem');
    if (op.type === 'earn') { $('#customAmount').value = ''; setAmount(1); }
    else {
      $('#redeemTitle').textContent = op.title;
      $('#redeemCost').textContent = `Спишется ${op.cost} ${stampWord(op.cost)} · останется ${guest.stamps - op.cost}`;
    }
  }
  function setAmount(amount, custom = false) {
    const n = Number(amount);
    selectedAmount = Number.isInteger(n) && n >= 1 ? Math.min(n, me?.config?.maxAmount || 100) : 0;
    $$('.amount-buttons button').forEach(button => button.classList.toggle('selected', !custom && Number(button.dataset.amount) === selectedAmount));
    $('#selectedAmount').textContent = selectedAmount || '—';
    $('#stampWord').textContent = stampWord(selectedAmount || 5);
    $('#confirmEarn').disabled = !selectedAmount;
  }

  async function confirm(button) {
    if (!scanned || button.disabled) return;
    button.disabled = true;
    const { ok, data } = await api('/confirm', { code: scanned.code, amount: selectedAmount });
    if (!ok) {
      button.disabled = false;
      haptic('error');
      toast(errorText(data));
      if (['expired', 'insufficient', 'bad_code', 'used'].includes(data.error)) { resetScanner(); setScanError(errorText(data)); }
      return;
    }
    const r = data.result;
    showDone(r, data.repeat);
    haptic('success');
    scanned = null;
    button.disabled = false;
  }
  function showDone(r, repeat) {
    showPanel('done');
    $('#doneTitle').textContent = repeat ? 'Уже подтверждено' : r.type === 'earn' ? 'Печати начислены' : 'Подарок выдан';
    $('#doneText').textContent = r.type === 'earn'
      ? `+${r.amount} ${stampWord(r.amount)}. У гостя теперь ${r.balance} ${stampWord(r.balance)}.`
      : `${r.title}: списано ${r.cost} ${stampWord(r.cost)}. У гостя осталось ${r.balance} ${stampWord(r.balance)}.`;
    $('#doneMark').textContent = repeat ? '↺' : '✓';
  }

  // ---------- события ----------
  $('#earnButton').addEventListener('click', () => openQr('earn'));
  $('#redeemButton').addEventListener('click', () => {
    const c = costs();
    if (me.card.stamps >= c.large.cost) show($('#rewardModal'), true);
    else if (me.card.stamps >= c.small.cost) openQr('redeem', 'small');
  });
  $$('[data-reward-pick]').forEach(button => button.addEventListener('click', () => { show($('#rewardModal'), false); openQr('redeem', button.dataset.rewardPick); }));
  $$('[data-close-reward]').forEach(button => button.addEventListener('click', () => show($('#rewardModal'), false)));
  $$('[data-close-modal]').forEach(button => button.addEventListener('click', () => closeModal($('#qrModal'))));
  $$('[data-close-result]').forEach(button => button.addEventListener('click', () => { show($('#resultModal'), false); renderCard(); }));

  $('#cameraButton').addEventListener('click', startCamera);
  $('#manualToggle').addEventListener('click', () => { const f = $('#manualForm'); show(f, f.hidden); if (!f.hidden) $('#manualCode').focus(); });
  $('#manualForm').addEventListener('submit', event => { event.preventDefault(); lastCode = ''; onCode($('#manualCode').value.trim()); });
  $('#backToScan').addEventListener('click', resetScanner);
  $('#backToScanner').addEventListener('click', resetScanner);
  $$('.amount-buttons button').forEach(button => button.addEventListener('click', () => { $('#customAmount').value = ''; setAmount(button.dataset.amount); }));
  $('#customAmount').addEventListener('input', event => setAmount(event.target.value, true));
  $('#confirmEarn').addEventListener('click', event => confirm(event.currentTarget));
  $('#confirmRedeem').addEventListener('click', event => confirm(event.currentTarget));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { closeModal($('#qrModal')); show($('#rewardModal'), false); } });
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopCamera(); else if (baristaScene.classList.contains('active') && !$('#scanView').hidden) startCamera(); else if (me) refresh(); });

  // ---------- старт ----------
  skeleton();
  try { sdk?.ready(); } catch { /* вне мессенджера */ }
  if (!initData) fatal({});
  else loadConfig().then(refresh).then(ok => { if (ok) startPolling(5000); });
})();
