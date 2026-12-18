// مدير الجلسات: كل رقم واتساب ليه سوكيت لوحده وحالة لوحده في الداتابيز.
//
// القواعد:
//   - كل رقم بياخد توكن سري عند أول ربط ناجح. التوكن ده هو المفتاح الوحيد
//     لحالة الجلسة، ومفيش endpoint بيرجع حالة رقم تاني.
//   - عدد الجلسات اللي بتشتغل في نفس الوقت محدود بـ MAX_SESSIONS.
//   - الجلسة اللي بتفضل مفتوحة من غير ربط بتتقفل لوحدها بعد شوية.
//
// حاجات الربط بالكود (اتظبطت بعد أول تجربة حقيقية):
//   - نسخة واتساب لازم تكون أحدث نسخة، مش اللي جوه المكتبة. بنجيبها من
//     fetchLatestBaileysVersion وبنسجّلها في /healthz.
//   - لو السوكيت قفل قبل ما الموبايل يكتب الكود، الكود بيموت. لازم السوكيت
//     يترجع يتفتح فورًا، مش نفضل ماسكين سوكيت ميت.
//   - Baileys بيسجّل creds.me وقت طلب الكود. لو الربط ما كملش وسبناه،
//     الاتصال اللي بعده بيحاول يعمل login بمفاتيح مش مسجلة ويفشل. بنمسحه.
//   - الرقم لازم يبقى بصيغة دولية. الصفر اللي في الأول بيخلي واتساب يرفض
//     الربط من غير ما يقول السبب، فبنرفضه إحنا برسالة واضحة.

import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
} from '@whiskeysockets/baileys';

import { usePostgresAuthState } from './authState.js';
import { config } from './config.js';
import * as db from './db.js';
import { createMessageHandler } from './handlers.js';
import { logger } from './logger.js';
import { hashToken, newClaimId, newToken } from './tokens.js';

const READY_TIMEOUT_MS = 30_000;
const CLAIM_TTL_MS = 15 * 60 * 1000;
const VERSION_TIMEOUT_MS = 10_000;

const sessions = new Map(); // number -> session
const claims = new Map(); // claimId -> { number, createdAt, token }
const pairAttempts = new Map(); // number -> [timestamps]

// نسخة واتساب اللي بنتكلم بيها. بتتجاب مرة عند التشغيل، ولو فشلت بنكمل
// بالنسخة اللي جوه المكتبة (وبنسجّل إنها مش أحدث نسخة).
let waVersion = null;
let waVersionSource = 'bundled';
let waVersionCheckedAt = null;

export async function resolveWaVersion() {
  try {
    const result = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`timeout after ${VERSION_TIMEOUT_MS}ms`)), VERSION_TIMEOUT_MS),
      ),
    ]);
    if (Array.isArray(result?.version)) {
      waVersion = result.version;
      waVersionSource = result.isLatest ? 'latest' : 'bundled';
    }
    if (result?.error) {
      logger.warn(`could not fetch the latest WhatsApp version: ${result.error.message ?? result.error}`);
    }
  } catch (err) {
    waVersionSource = 'bundled';
    logger.warn(`could not fetch the latest WhatsApp version, using the bundled one: ${err.message}`);
  }
  waVersionCheckedAt = new Date().toISOString();
  logger.info(
    `whatsapp version: ${(waVersion ?? ['(bundled)']).join('.')} (${waVersionSource})`,
  );
  return whatsappVersion();
}

export function whatsappVersion() {
  return {
    version: waVersion,
    text: Array.isArray(waVersion) ? waVersion.join('.') : null,
    source: waVersionSource,
    checkedAt: waVersionCheckedAt,
  };
}

export const digits = (value) => String(value ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');
export const isPhone = (value) => /^\d{8,15}$/.test(String(value ?? ''));

/** الرقم بصيغة دولية: أرقام بس، ومن غير 00 اللي في الأول. */
export function normalizeNumber(value) {
  let cleaned = digits(value);
  if (cleaned.startsWith('00')) cleaned = cleaned.slice(2);
  return cleaned;
}

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  // expose = الرسالة دي مكتوبة لينا وإحنا عايزين المستخدم يشوفها زي ما هي.
  err.expose = true;
  return err;
}

function createEntry(number) {
  return {
    number,
    sock: null,
    connection: 'starting',
    registered: false,
    qrSeen: false,
    lastError: null,
    lastCloseCode: null,
    lastCloseAt: null,
    handler: createMessageHandler(number),
    starting: false,
    stopping: false,
    startedAt: null,
    pendingSince: Date.now(),
    pairingIssuedAt: null,
    reconnectTimer: null,
    expiryTimer: null,
    readyWaiters: [],
  };
}

function releaseWaiters(session) {
  const waiters = session.readyWaiters;
  session.readyWaiters = [];
  for (const resolve of waiters) resolve();
}

function waitUntilReady(session) {
  if (session.qrSeen || session.connection === 'open') return Promise.resolve();
  return new Promise((resolve, reject) => {
    let timer = null;
    const ready = () => {
      if (timer) clearTimeout(timer);
      session.readyWaiters = session.readyWaiters.filter((entry) => entry !== ready);
      resolve();
    };
    timer = setTimeout(() => {
      session.readyWaiters = session.readyWaiters.filter((entry) => entry !== ready);
      reject(httpError(503, 'الاتصال بواتساب لسه مش جاهز. جرب تاني بعد ثواني.'));
    }, READY_TIMEOUT_MS);
    session.readyWaiters.push(ready);
  });
}

function clearTimers(session) {
  if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
  if (session.expiryTimer) clearTimeout(session.expiryTimer);
  session.reconnectTimer = null;
  session.expiryTimer = null;
}

/** الجلسة اللي اتطلب لها كود بتاخد المهلة كاملة من وقت طلب الكود. */
function armPendingExpiry(session) {
  if (session.expiryTimer) clearTimeout(session.expiryTimer);
  session.expiryTimer = setTimeout(() => {
    const current = sessions.get(session.number);
    if (current && !current.registered) {
      logger.info({ number: session.number }, 'pending session expired');
      stopSession(session.number).catch(() => {});
    }
  }, config.pendingSessionMinutes * 60 * 1000);
}

/** السوكيت ده لسه ينفع نبعت عليه؟ */
function socketAlive(session) {
  if (!session?.sock || session.stopping) return false;
  return ['starting', 'connecting', 'open'].includes(session.connection);
}

async function onOpen(session) {
  session.connection = 'open';
  session.registered = true;
  session.lastError = null;
  session.qrSeen = true;
  clearTimers(session);
  releaseWaiters(session);

  const row = await db.getSession(session.number);
  if (row && !row.tokenHash) {
    const token = newToken();
    await db.setSessionToken(session.number, hashToken(token));
    // التوكن بيتسلّم مرة واحدة للمتصفح اللي طلب الكود، وبعدها بيتشال من الذاكرة.
    for (const claim of claims.values()) {
      if (claim.number === session.number && !claim.token) claim.token = token;
    }
  }

  logger.info({ number: session.number }, 'session connected');
  await db.recordEvent(session.number, 'connected', `متصل برقم ${session.number}`);
}

async function onClose(session, code) {
  session.connection = 'close';
  session.qrSeen = false;
  session.lastCloseCode = code ?? null;
  session.lastCloseAt = new Date().toISOString();

  // السوكيت المقفول بيتشال فورًا. لو سبناه، أي محاولة ربط بعد كده هتلاقي
  // سوكيت ميت وترجع تقول "مش جاهز" بدل ما تفتح واحد جديد.
  const dead = session.sock;
  session.sock = null;
  try {
    dead?.end(undefined);
  } catch {
    /* ignore */
  }

  if (session.stopping) return;

  // لو كان فيه كود في إيد المستخدم والسوكيت قفل، الكود ده مات.
  if (session.pairingIssuedAt && !session.registered) {
    logger.warn(
      { number: session.number, code, sinceCodeMs: Date.now() - session.pairingIssuedAt },
      'pairing socket closed before the phone confirmed the code',
    );
    await db
      .recordEvent(
        session.number,
        'pair_lost',
        `الاتصال قفل قبل ما الموبايل يأكد الكود (${code ?? 'unknown'})`,
      )
      .catch(() => {});
  }

  if (code === DisconnectReason.loggedOut || [401, 403, 411].includes(code)) {
    session.registered = false;
    session.lastError = 'logged_out';
    logger.warn({ number: session.number, code }, 'session logged out');
    await db.resetSession(session.number);
    await db.recordEvent(session.number, 'logged_out', 'الجلسة اتلغت من الموبايل، محتاج ربط جديد');
    return;
  }

  if (code === DisconnectReason.connectionReplaced || code === 440) {
    session.lastError = 'connection_replaced';
    await db.recordEvent(session.number, 'error', 'جهاز تاني خد الجلسة');
    return;
  }

  // restartRequired (515) معناه واتساب عايز اتصال جديد على نفس المفاتيح،
  // وده بيحصل كتير أثناء الربط، فلازم نرجع بسرعة.
  const delay = code === DisconnectReason.restartRequired ? 250 : 3_000;
  session.lastError = code ? `closed_${code}` : 'closed';
  logger.warn({ number: session.number, code, delay }, 'session closed, reconnecting');
  session.reconnectTimer = setTimeout(() => {
    startSession(session.number, { force: true }).catch((err) => {
      logger.error({ number: session.number, err: err.message }, 'reconnect failed');
      session.reconnectTimer = setTimeout(() => {
        startSession(session.number, { force: true }).catch(() => {});
      }, 15_000);
    });
  }, delay);
}

async function onConnectionUpdate(session, thisSock, update) {
  if (thisSock !== session.sock) return;
  const { connection, lastDisconnect, qr } = update;

  if (qr) {
    session.qrSeen = true;
    if (session.connection !== 'open') session.connection = 'connecting';
    releaseWaiters(session);
  }
  if (connection === 'connecting') session.connection = 'connecting';
  if (connection === 'open') {
    await onOpen(session);
    return;
  }
  if (connection === 'close') {
    const error = lastDisconnect?.error;
    const code = error?.output?.statusCode ?? error?.data?.statusCode ?? 0;
    const reason = error?.message ?? lastDisconnect?.error?.output?.payload?.message;
    if (reason) logger.warn({ number: session.number, code, reason }, 'connection closed');
    await onClose(session, code);
  }
}

/** بيفتح سوكيت للرقم، أو بيرجع اللي شغال بالفعل. */
export async function startSession(number, { force = false } = {}) {
  const existing = sessions.get(number);
  if (existing && existing.starting) return existing;
  if (existing && !force && socketAlive(existing)) return existing;

  const session = existing ?? createEntry(number);
  sessions.set(number, session);

  // سوكيت ميت أو طلب إعادة تشغيل: بنقفل القديم قبل ما نفتح جديد.
  if (session.sock) {
    try {
      session.sock.end(undefined);
    } catch {
      /* ignore */
    }
    session.sock = null;
  }

  session.starting = true;
  session.stopping = false;
  session.connection = 'starting';

  try {
    const { state, saveCreds } = await usePostgresAuthState(number);

    // لو الربط ما كملش، creds.me بيفضل متسجل، وBaileys بيعتبر إن الجهاز
    // مسجل فيحاول يعمل login بمفاتيح مش مسجلة على السيرفر → فشل.
    if (!state.creds.registered && (state.creds.me || state.creds.pairingCode)) {
      state.creds.me = undefined;
      state.creds.pairingCode = undefined;
      await saveCreds().catch((err) =>
        logger.warn({ number, err: err.message }, 'could not clear half-finished pairing creds'),
      );
    }

    session.registered = Boolean(state.creds.registered);

    const waLogger = logger.child({ module: `baileys:${number}` }, { level: config.baileysLogLevel });
    const thisSock = makeWASocket({
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, waLogger),
      },
      logger: waLogger,
      browser: Browsers.macOS('Chrome'),
      version: waVersion ?? undefined,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      getMessage: async () => undefined,
    });

    session.sock = thisSock;
    session.startedAt = Date.now();

    thisSock.ev.on('creds.update', () => {
      saveCreds().catch((err) =>
        logger.error({ number, err: err.message }, 'could not save creds'),
      );
    });
    thisSock.ev.on('connection.update', (update) => {
      onConnectionUpdate(session, thisSock, update).catch((err) =>
        logger.error({ number, err: err.message }, 'connection update failed'),
      );
    });
    thisSock.ev.on('messages.upsert', (upsert) => {
      try {
        session.handler(thisSock, upsert);
      } catch (err) {
        logger.error({ number, err: err.message }, 'handler error');
      }
    });

    if (!session.expiryTimer && !session.registered) armPendingExpiry(session);

    logger.info(
      { number, registered: session.registered, version: waVersion ?? 'bundled' },
      'session started',
    );
    return session;
  } catch (err) {
    // فشل الفتح ميسيبش جلسة وهمية واخدة مكان في الحد الأقصى.
    if (!session.sock) sessions.delete(number);
    throw err;
  } finally {
    session.starting = false;
  }
}

export async function stopSession(number) {
  const session = sessions.get(number);
  if (!session) return false;
  session.stopping = true;
  clearTimers(session);
  sessions.delete(number);
  try {
    session.handler?.stop?.();
  } catch {
    /* ignore */
  }
  try {
    session.sock?.end(undefined);
  } catch {
    /* ignore */
  }
  session.sock = null;
  return true;
}

/** بيفصل الجلسة ويمسح الربط، فصاحبها لازم يربط تاني بكود جديد. */
export async function resetSession(number) {
  const session = sessions.get(number);
  if (session?.sock) {
    session.stopping = true;
    try {
      await session.sock.logout();
    } catch {
      /* ignore */
    }
  }
  await stopSession(number);
  await db.resetSession(number);
  await db.recordEvent(number, 'logout', 'تم فصل الجلسة');
  return true;
}

// ---------------------------------------------------------------------------
// الربط
// ---------------------------------------------------------------------------

export async function requestPairing(rawNumber) {
  const number = normalizeNumber(rawNumber);

  // الصفر اللي في الأول أخطر حاجة: الرقم بيعدي التحقق، والكود بيتعمل لرقم
  // مش بتاع صاحب الموبايل، وواتساب بيرد "Couldn't link device" من غير سبب.
  if (number.startsWith('0')) {
    throw httpError(
      400,
      'اكتب الرقم بكود الدولة من غير الصفر اللي في الأول. مثال: 201234567890.',
    );
  }
  if (!isPhone(number)) {
    throw httpError(400, 'الرقم مش صح. اكتبه بكود الدولة، أرقام بس، من غير + أو مسافات.');
  }

  const row = await db.getSession(number);
  if (row?.blocked) throw httpError(403, 'الرقم ده موقوف. كلم المطور.');

  const existing = sessions.get(number);
  if (existing?.registered || existing?.sock?.authState?.creds?.registered || row?.pairedAt) {
    throw httpError(409, 'الرقم ده مربوط بالفعل. لو مش انت اللي ربطته، كلم المطور.');
  }

  const now = Date.now();
  const attempts = (pairAttempts.get(number) ?? []).filter((at) => now - at < 60 * 60 * 1000);
  if (attempts.length >= config.pairsPerNumberPerHour) {
    throw httpError(429, 'طلبت كود كتير للرقم ده. استنى شوية.');
  }
  const lastAt = attempts[attempts.length - 1] ?? 0;
  const wait = lastAt + config.pairCooldownMs - now;
  if (lastAt && wait > 0) {
    throw httpError(429, `استنى ${Math.ceil(wait / 1000)} ثانية قبل ما تطلب كود تاني.`);
  }

  if (!existing && sessions.size >= config.maxSessions) {
    throw httpError(
      503,
      `السيرفر واصل حده (${config.maxSessions} جلسات شغالة). جرب تاني بعد شوية.`,
    );
  }

  await db.upsertSession(number);
  const session = await startSession(number);
  await waitUntilReady(session);

  // السوكيت ممكن يكون قفل في اللحظة دي، والكود على سوكيت ميت مش هيربط حاجة.
  if (!socketAlive(session)) {
    logger.warn({ number, connection: session.connection }, 'socket not alive, reopening before the code');
    const reopened = await startSession(number, { force: true });
    await waitUntilReady(reopened);
  }

  let code;
  try {
    code = await session.sock.requestPairingCode(number);
  } catch (err) {
    const reason = String(err?.message ?? err);
    logger.warn({ number, jid: `${number}@s.whatsapp.net`, reason }, 'whatsapp refused the pairing code');
    await db.recordEvent(number, 'pair_error', `واتساب رفض طلب الكود: ${reason.slice(0, 120)}`);
    throw httpError(502, 'واتساب رفض طلب الكود. جرب تاني بعد شوية.');
  }

  attempts.push(Date.now());
  pairAttempts.set(number, attempts);
  session.pairingIssuedAt = Date.now();
  armPendingExpiry(session);

  const claim = newClaimId();
  claims.set(claim, { number, createdAt: Date.now(), token: null });
  await db.recordEvent(number, 'pairing_code', `اتطلب كود ربط للرقم ${number}`);
  logger.info({ number, jid: `${number}@s.whatsapp.net` }, 'pairing code issued');

  // الرقم بيرجع للصفحة عشان تتأكد إن الكود اتعمل للرقم الصح.
  return { code, claim, number };
}

/** المتصفح بيسأل بالـ claim لحد ما الجلسة تتصل، وبعدها بياخد التوكن مرة واحدة. */
export function readClaim(claimId) {
  const claim = claims.get(String(claimId ?? ''));
  if (!claim) return { status: 'unknown' };
  if (Date.now() - claim.createdAt > CLAIM_TTL_MS) {
    claims.delete(claimId);
    return { status: 'expired' };
  }
  if (!claim.token) return { status: 'pending' };
  claims.delete(claimId);
  return { status: 'ready', token: claim.token, number: claim.number };
}

/** بيرجع رقم الجلسة من التوكن، أو null. */
export async function numberForToken(token) {
  if (!token) return null;
  const row = await db.getSessionByTokenHash(hashToken(String(token)));
  return row ? row.number : null;
}

// ---------------------------------------------------------------------------
// الحالة
// ---------------------------------------------------------------------------

export async function sessionStatus(number) {
  const row = await db.getSession(number);
  if (!row) return null;
  const session = sessions.get(number);
  return {
    number,
    connection: session?.connection ?? 'stopped',
    registered: Boolean(row.pairedAt),
    blocked: row.blocked,
    lastError: session?.lastError ?? null,
    lastCloseCode: session?.lastCloseCode ?? null,
    lastCloseAt: session?.lastCloseAt ?? null,
    pairingIssuedAt: session?.pairingIssuedAt ?? null,
    messageCount: row.messageCount,
    stickerCount: row.stickerCount,
    lastSeenAt: row.lastSeenAt,
    pairedAt: row.pairedAt,
    maxStickerKb: Math.round(config.maxStickerBytes / 1024),
    maxAudioSeconds: config.soundStickerMaxSeconds,
  };
}

export function runningCount() {
  return sessions.size;
}

// ---------------------------------------------------------------------------
// الأدمن
// ---------------------------------------------------------------------------

export async function adminSessions() {
  const rows = await db.listAllSessions();
  return rows.map((row) => {
    const session = sessions.get(row.number);
    return {
      number: row.number,
      connection: session?.connection ?? (row.pairedAt ? 'stopped' : 'pending'),
      registered: Boolean(row.pairedAt),
      running: Boolean(session?.sock),
      blocked: row.blocked,
      messageCount: row.messageCount,
      stickerCount: row.stickerCount,
      lastSeenAt: row.lastSeenAt,
      pairedAt: row.pairedAt,
      lastCloseCode: session?.lastCloseCode ?? null,
    };
  });
}

export async function adminSetBlocked(number, blocked) {
  if (!isPhone(number)) throw httpError(400, 'الرقم مش صح.');
  const row = await db.setSessionBlocked(number, blocked);
  if (!row) throw httpError(404, 'الرقم ده مش موجود.');
  if (blocked) {
    await stopSession(number);
    await db.recordEvent(number, 'blocked', 'اتوقف من لوحة التحكم');
  } else {
    await db.recordEvent(number, 'unblocked', 'اتفك الحظر من لوحة التحكم');
    if (row.pairedAt) startSession(number).catch(() => {});
  }
  return row;
}

/** بيشغّل الجلسات المحفوظة عند بدء السيرفر. */
export async function restoreSessions() {
  const numbers = await db.listPairedSessionNumbers();
  const slice = numbers.slice(0, config.maxSessions);
  if (numbers.length > slice.length) {
    logger.warn(
      { found: numbers.length, started: slice.length },
      'more saved sessions than MAX_SESSIONS, the rest stay stopped',
    );
  }
  for (const number of slice) {
    startSession(number).catch((err) =>
      logger.error({ number, err: err.message }, 'could not restore session'),
    );
  }
  return slice.length;
}

export async function stopAllSessions() {
  const numbers = [...sessions.keys()];
  for (const number of numbers) await stopSession(number);
}
