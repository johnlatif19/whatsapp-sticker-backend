// الصفحة الرئيسية: صاحب الرقم بيربط رقمه، بياخد توكن سري مرة واحدة،
// وبعد كده كل طلب بيروح بالتوكن ده. الصفحة مش بتشوف غير جلسة صاحبها.

const TOKEN_KEY = 'stickerbot.token';
const NUMBER_KEY = 'stickerbot.number';

const $ = (id) => document.getElementById(id);

const el = {
  pairCard: $('pairCard'),
  numberInput: $('numberInput'),
  pairBtn: $('pairBtn'),
  codeBox: $('codeBox'),
  codeInput: $('codeInput'),
  codeNumber: $('codeNumber'),
  copyBtn: $('copyBtn'),
  waitHint: $('waitHint'),
  pairError: $('pairError'),
  statusCard: $('statusCard'),
  dot: $('dot'),
  stateText: $('stateText'),
  stateHint: $('stateHint'),
  stickerCount: $('stickerCount'),
  messageCount: $('messageCount'),
  maxSeconds: $('maxSeconds'),
  events: $('events'),
  sessionNote: $('sessionNote'),
  logoutBtn: $('logoutBtn'),
  usersCard: $('usersCard'),
  usersTotal: $('usersTotal'),
  usersList: $('usersList'),
};

let token = localStorage.getItem(TOKEN_KEY) || '';
let pollTimer = null;
let claimTimer = null;
let pairing = false;
let lastState = null;

const onlyDigits = (value) => String(value ?? '').replace(/\D/g, '');

// الرقم اللي بيتكتب هنا غالباً من غير كود الدولة، والسيرفر بيبعت لواتساب
// اللي مكتوب بالحرف. فبنضيف كود مصر تلقائياً بدل ما الربط يفشل من غير سبب.
const EG_DIAL = '20';
function toIntlNumber(raw) {
  let n = onlyDigits(raw);
  if (n.startsWith('00')) n = n.slice(2);
  if (n.startsWith('0')) return EG_DIAL + n.slice(1);      // 01012345678
  if (n.length === 10 && n.startsWith('1')) return EG_DIAL + n; // 1012345678
  return n;
}
const api = (path, options = {}) => window.apiRequest(path, { ...options, session: token });

function showError(node, message) {
  node.textContent = message;
  node.hidden = false;
}

function hideError(node) {
  node.textContent = '';
  node.hidden = true;
}

function showPair(message) {
  el.pairCard.hidden = false;
  el.statusCard.hidden = true;
  el.usersCard.hidden = true;
  if (message) showError(el.pairError, message);
}

function showStatus() {
  el.pairCard.hidden = true;
  el.statusCard.hidden = false;
}

function forgetToken(message) {
  token = '';
  localStorage.removeItem(TOKEN_KEY);
  stopPolling();
  stopClaimPolling();
  el.codeBox.hidden = true;
  el.codeInput.value = '';
  el.codeNumber.hidden = true;
  showPair(message);
}

function setPairButton() {
  if (pairing) {
    el.pairBtn.disabled = true;
    el.pairBtn.textContent = 'بيجيب الكود...';
    return;
  }
  el.pairBtn.disabled = false;
  el.pairBtn.textContent = el.codeInput.value ? 'كود جديد' : 'هات كود الربط';
}

function renderState(state) {
  lastState = state;
  const { connection, registered, lastError, number, blocked } = state;

  let dot = 'warn';
  let text = 'مش متصل';
  let hint = 'بيحاول يتصل تاني لوحده. لو فضل كده دقيقة، اطلب كود جديد.';

  if (blocked) {
    dot = 'bad';
    text = 'الجلسة موقوفة';
    hint = 'الجلسة دي اتوقفت من المطور. كلمه على لينك التواصل تحت.';
  } else if (connection === 'open' && registered) {
    dot = 'ok';
    text = 'متصل';
    hint = `البوت شغال على رقم ${number}. ابعت فيديو في أي شات أو جروب.`;
  } else if (lastError === 'logged_out') {
    dot = 'bad';
    text = 'الجلسة اتلغت';
    hint = 'الجهاز اتفصل من على الموبايل. اطلب كود جديد واربط تاني.';
  } else if (lastError === 'connection_replaced') {
    dot = 'bad';
    text = 'جهاز تاني خد الجلسة';
    hint = 'افصل الجهاز التاني من الأجهزة المرتبطة، وبعدين اربط من هنا تاني.';
  } else if (connection === 'starting') {
    dot = 'warn';
    text = 'السيرفر بيصحى';
    hint = 'استنى ثواني.';
  } else if (connection === 'connecting') {
    dot = 'warn';
    text = registered ? 'بيتصل...' : 'مستني الربط';
    hint = registered ? 'بيحاول يرجع الاتصال.' : 'اطلب كود الربط واكتبه في واتساب.';
  }

  el.dot.className = `dot ${dot}`;
  el.stateText.textContent = text;
  el.stateHint.textContent = hint;

  el.stickerCount.textContent = String(state.stickerCount ?? 0);
  el.messageCount.textContent = String(state.messageCount ?? 0);
  el.maxSeconds.textContent = String(state.maxAudioSeconds ?? 10);
  el.sessionNote.textContent = `الجلسة دي محفوظة في المتصفح ده بس. متسحش بيانات الموقع، وإلا هتحتاج تربط تاني.`;
  el.logoutBtn.hidden = !registered;

  el.events.innerHTML = '';
  for (const event of state.events ?? []) {
    const li = document.createElement('li');
    const time = document.createElement('time');
    const when = new Date(event.ts);
    time.textContent = Number.isNaN(when.getTime())
      ? ''
      : when.toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' });
    const span = document.createElement('span');
    span.textContent = event.message || event.kind;
    li.append(time, span);
    el.events.append(li);
  }
}

function shortWhen(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? date.toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('ar-EG-u-nu-latn', { day: 'numeric', month: 'short' });
}

function renderUsers(payload) {
  const users = payload?.users ?? [];
  el.usersCard.hidden = users.length === 0;
  el.usersTotal.textContent = String(payload?.total ?? users.length);

  el.usersList.innerHTML = '';
  for (const user of users) {
    const li = document.createElement('li');
    li.className = user.blocked ? 'user blocked' : 'user';

    const number = document.createElement('span');
    number.className = 'unum';
    number.dir = 'ltr';
    number.textContent = user.number;

    const meta = document.createElement('span');
    meta.className = 'umeta';
    meta.textContent = `${user.messageCount} رسالة · ${shortWhen(user.lastSeen)}`;

    const button = document.createElement('button');
    button.className = 'btn tiny ghost';
    button.textContent = user.blocked ? 'إلغاء الحظر' : 'حظر';
    button.addEventListener('click', () => toggleUser(user.number, !user.blocked, button));

    li.append(number, meta, button);
    el.usersList.append(li);
  }
}

async function toggleUser(number, blocked, button) {
  button.disabled = true;
  try {
    await api(blocked ? '/api/users/block' : '/api/users/unblock', {
      method: 'POST',
      body: { number },
    });
    await refresh({ notify: true });
  } catch (err) {
    button.disabled = false;
    if (err.status === 401) {
      forgetToken('الجلسة القديمة انتهت. اربط الرقم تاني.');
      return;
    }
    window.alert(err.message);
  }
}

async function refresh({ notify = false } = {}) {
  if (!token) {
    showPair();
    return null;
  }
  try {
    const [state, users] = await Promise.all([
      api('/api/status'),
      api('/api/users').catch(() => null),
    ]);
    showStatus();
    renderState(state);
    renderUsers(users);
    return state;
  } catch (err) {
    if (err.status === 401) {
      // التوكن اللي في المتصفح مش موجود في الداتابيز: جلسة قديمة، أو الداتابيز
      // اتعملت من جديد، أو الجلسة اتفصلت. بنمسحه بهدوء ونرجع للصفحة العادية
      // من غير رسالة، لأن الزائر مالوش ذنب ومش المفروض يفك شفرة خطأ.
      forgetToken();
      if (notify) showError(el.pairError, 'الجلسة القديمة انتهت. اربط الرقم تاني.');
      return null;
    }
    if (err.status === 403) {
      showStatus();
      renderState({ ...(lastState ?? {}), blocked: true, connection: 'close' });
      return null;
    }
    el.stateHint.textContent = 'مش قادر أوصل للسيرفر. اتأكد إن الباك اند شغال.';
    throw err;
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    if (!document.hidden) refresh().catch(() => {});
  }, 5000);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

function stopClaimPolling() {
  if (claimTimer) clearInterval(claimTimer);
  claimTimer = null;
  el.waitHint.hidden = true;
}

// بنسأل السيرفر بالـ claim لحد ما الربط يخلص، وبعدها بناخد التوكن مرة واحدة.
function watchClaim(claim) {
  stopClaimPolling();
  el.waitHint.hidden = false;
  let tries = 0;

  claimTimer = setInterval(async () => {
    tries += 1;
    if (tries > 150) {
      stopClaimPolling();
      showError(el.pairError, 'الربط أخد وقت طويل. جرب تطلب كود جديد.');
      return;
    }
    try {
      const result = await window.apiRequest(`/api/claim?claim=${encodeURIComponent(claim)}`);
      if (result.status !== 'ready') return;
      stopClaimPolling();
      token = result.token;
      localStorage.setItem(TOKEN_KEY, token);
      el.codeBox.hidden = true;
      el.codeInput.value = '';
      el.codeNumber.hidden = true;
      hideError(el.pairError);
      await refresh();
      startPolling();
    } catch (err) {
      if (err.status === 202) return;
      stopClaimPolling();
      if (err.status === 404) {
        showError(el.pairError, 'الطلب ده خلص أو انتهت صلاحيته. اطلب كود جديد.');
      }
    }
  }, 2000);
}

async function requestCode() {
  if (pairing) return;
  const number = toIntlNumber(el.numberInput.value);
  el.numberInput.value = number;
  if (number.length < 8) {
    showError(el.pairError, 'اكتب الرقم بكود الدولة، أرقام بس.');
    return;
  }

  pairing = true;
  hideError(el.pairError);
  setPairButton();

  try {
    const { code, claim, number: usedNumber } = await window.apiRequest('/api/pair', {
      method: 'POST',
      body: { number },
    });
    localStorage.setItem(NUMBER_KEY, usedNumber || number);
    el.codeInput.value = code;
    // الرقم اللي الكود اتعمل له فعلاً: لو مش رقم صاحب الموبايل، الربط هيفشل
    // من غير سبب واضح، فبنوريه قبل ما يكتب الكود.
    el.codeNumber.textContent = `الكود ده اتعمل للرقم ${usedNumber || number}. لو مش رقمك، اطلب كود جديد بالرقم الصح.`;
    el.codeNumber.hidden = false;
    el.codeBox.hidden = false;
    watchClaim(claim);
  } catch (err) {
    showError(el.pairError, err.message);
  } finally {
    pairing = false;
    setPairButton();
  }
}

async function copyCode() {
  const value = el.codeInput.value;
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    el.codeInput.select();
    document.execCommand('copy');
  }
  el.copyBtn.textContent = 'اتنسخ ✓';
  setTimeout(() => {
    el.copyBtn.textContent = 'نسخ';
  }, 1500);
}

async function logout() {
  const sure = window.confirm('هتفصل الجلسة من على السيرفر. هتحتاج تربط بكود جديد. تمام؟');
  if (!sure) return;
  el.logoutBtn.disabled = true;
  try {
    await api('/api/logout', { method: 'POST' });
  } catch (err) {
    if (err.status !== 401) window.alert(err.message);
  } finally {
    el.logoutBtn.disabled = false;
    forgetToken('اتفصلت. اربط الرقم تاني لما تحب.');
  }
}

function boot() {
  el.numberInput.value = localStorage.getItem(NUMBER_KEY) || '';
  setPairButton();

  if (!token) {
    showPair();
    return;
  }

  refresh()
    .then(() => startPolling())
    .catch(() => {});
}

el.pairBtn.addEventListener('click', requestCode);
el.copyBtn.addEventListener('click', copyCode);
el.logoutBtn.addEventListener('click', logout);
el.numberInput.addEventListener('input', () => {
  el.numberInput.value = onlyDigits(el.numberInput.value);
});
el.numberInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') requestCode();
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && token) refresh().catch(() => {});
});

boot();
