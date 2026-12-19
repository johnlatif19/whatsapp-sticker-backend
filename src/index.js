// السيرفر: API للصفحة العامة ولوحة التحكم. كل رقم واتساب ليه جلسته وتوكنه.
//
// الأمان:
//   - الصفحة العامة بتتكلم بتوكن الجلسة (x-session-token)، والتوكن بيتسلّم مرة
//     واحدة للمتصفح اللي ربط الرقم، ومفيش endpoint بيرجع حالة رقم تاني.
//   - لوحة التحكم بتتكلم بتوكن أدمن (x-admin-token) بعد يوزر وباسورد متشفرين.
//   - الربط محدود لكل IP ولكل رقم، وعدد الجلسات محدود بـ MAX_SESSIONS.
//   - مفيش أي endpoint بيرجع الـ creds أو مفاتيح Signal، لا قراءة ولا تصدير.

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import express from 'express';
import { rateLimit } from 'express-rate-limit';

import { checkAdminToken, issueAdminToken, revokeAdminToken } from './admin.js';
import { config } from './config.js';
import {
  closeDb,
  connectionInfo,
  countUsers,
  getSession,
  initDb,
  listUsers,
  recentEvents,
  setUserBlocked,
} from './db.js';
import { ffmpegPath, ffprobePath, hasFfmpeg, hasFfprobe } from './ffmpeg.js';
import { logger } from './logger.js';
import * as manager from './sessions.js';
import { verifyPassword } from './tokens.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDir = path.join(rootDir, '..', 'frontend', 'public');

function fail(message) {
  console.error(`\n[خطأ] ${message}\n`);
  process.exit(1);
}

if (!config.databaseUrl) {
  fail('DATABASE_URL فاضي. حط رابط Postgres (Neon أو Railway) في متغيرات البيئة.');
}
if (!config.adminUsername || !config.adminPasswordHash) {
  logger.warn('ADMIN_USERNAME أو ADMIN_PASSWORD_HASH ناقص، لوحة التحكم هتفضل مقفولة.');
}

const ffmpegReady = hasFfmpeg();
if (!ffmpegReady) logger.error('ffmpeg مش موجود على السيرفر. البوت مش هيعرف يعمل ستيكرات.');
if (!hasFfprobe()) logger.warn('ffprobe مش موجود، الستيكرات هتطلع من غير صوت.');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// CORS: لو CORS_ORIGIN فيه دومينات، بنسمح لها بس. لو فاضي بنسمح لأي أصل،
// لأن التوكن هو الحماية الحقيقية (هيدر مش كوكي، فمفيش CSRF).
const allowedOrigins = new Set(config.corsOrigins);

app.use((req, res, next) => {
  const origin = req.get('origin');
  if (allowedOrigins.size === 0) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-session-token, x-admin-token');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  return next();
});

app.use(express.json({ limit: '8kb' }));

// لو الفرونت اند موجود جنب الباك اند بنقدمه، فالصفحات بتشتغل بنفس المسارات
// اللي على فيرسل: / و /login-john و /dashboard (من غير .html).
// extensions: ['html'] هي اللي بتخلي /login-john يلاقي login-john.html.
if (existsSync(webDir)) {
  app.use(express.static(webDir, { extensions: ['html'], maxAge: '1h' }));
  app.get(['/login-john', '/login-john.html'], (req, res) =>
    res.sendFile(path.join(webDir, 'login-john.html')),
  );
  app.get(['/dashboard', '/dashboard.html'], (req, res) =>
    res.sendFile(path.join(webDir, 'dashboard.html')),
  );
  app.get(['/', '/index.html'], (req, res) => res.sendFile(path.join(webDir, 'index.html')));
}

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'sticker-bot backend', sessions: manager.runningCount() });
});

app.get('/healthz', (req, res) => {
  const wa = manager.whatsappVersion();
  res.json({
    ok: true,
    ffmpeg: ffmpegReady,
    ffmpegPath: ffmpegPath(),
    ffprobePath: ffprobePath(),
    whatsappVersion: wa.text,
    whatsappVersionSource: wa.source,
    whatsappVersionCheckedAt: wa.checkedAt,
    databaseTls: connectionInfo.sslMode,
    databaseVerified: connectionInfo.verified,
    sessions: manager.runningCount(),
    maxSessions: config.maxSessions,
    uptimeSeconds: Math.round(process.uptime()),
  });
});

const tooMany = (req, res) =>
  res.status(429).json({ error: 'rate', message: 'محاولات كتير. استنى شوية وجرب تاني.' });

const apiLimiter = rateLimit({ windowMs: 10 * 60 * 1000, limit: 600, legacyHeaders: false, handler: tooMany });
const pairLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 8, legacyHeaders: false, handler: tooMany });
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  legacyHeaders: false,
  handler: tooMany,
});

app.use('/api', apiLimiter);

// ---------------------------------------------------------------------------
// عام: الربط
// ---------------------------------------------------------------------------

app.post('/api/pair', pairLimiter, async (req, res) => {
  const { number } = req.body ?? {};
  const result = await manager.requestPairing(number);
  res.json(result);
});

app.get('/api/claim', (req, res) => {
  const result = manager.readClaim(req.query.claim);
  if (result.status === 'pending') return res.status(202).json({ status: 'pending' });
  if (result.status === 'ready') {
    return res.json({ status: 'ready', token: result.token, number: result.number });
  }
  return res.status(404).json({
    status: result.status,
    message: 'الطلب ده خلص أو انتهت صلاحيته. اطلب كود جديد.',
  });
});

// ---------------------------------------------------------------------------
// جلسة صاحب الرقم
// ---------------------------------------------------------------------------

async function sessionAuth(req, res, next) {
  const number = await manager.numberForToken(req.get('x-session-token'));
  if (!number) {
    return res.status(401).json({ error: 'token', message: 'الجلسة مش معروفة. اربط الرقم تاني.' });
  }
  const row = await getSession(number);
  if (!row) {
    return res.status(401).json({ error: 'token', message: 'الجلسة مش موجودة. اربط الرقم تاني.' });
  }
  if (row.blocked) {
    return res.status(403).json({ error: 'blocked', message: 'الجلسة دي موقوفة. كلم المطور.' });
  }
  req.sessionNumber = number;
  return next();
}

app.get('/api/status', sessionAuth, async (req, res) => {
  const number = req.sessionNumber;
  const [state, events, usersTotal] = await Promise.all([
    manager.sessionStatus(number),
    recentEvents(number, 8),
    countUsers(number),
  ]);
  res.json({ ...state, events, usersTotal, maxSessions: config.maxSessions });
});

app.post('/api/logout', sessionAuth, async (req, res) => {
  await manager.resetSession(req.sessionNumber);
  res.json({ ok: true });
});

app.get('/api/users', sessionAuth, async (req, res) => {
  const number = req.sessionNumber;
  const [users, total] = await Promise.all([listUsers(number, 50), countUsers(number)]);
  res.json({ users, total });
});

const onlyDigits = (value) => String(value ?? '').replace(/\D/g, '');

app.post('/api/users/block', sessionAuth, async (req, res) => {
  const number = onlyDigits(req.body?.number);
  if (!manager.isPhone(number)) throw manager.httpError(400, 'الرقم مش صح.');
  const row = await setUserBlocked(req.sessionNumber, number, true);
  res.json({ ok: true, user: { number: row.number, blocked: row.blocked } });
});

app.post('/api/users/unblock', sessionAuth, async (req, res) => {
  const number = onlyDigits(req.body?.number);
  if (!manager.isPhone(number)) throw manager.httpError(400, 'الرقم مش صح.');
  const row = await setUserBlocked(req.sessionNumber, number, false);
  res.json({ ok: true, user: { number: row.number, blocked: row.blocked } });
});

// ---------------------------------------------------------------------------
// الأدمن
// ---------------------------------------------------------------------------

app.post('/api/admin/login', adminLimiter, async (req, res) => {
  if (!config.adminUsername || !config.adminPasswordHash) {
    throw manager.httpError(503, 'لوحة التحكم مش متظبطة على السيرفر (ADMIN_USERNAME / ADMIN_PASSWORD_HASH).');
  }
  const { username, password } = req.body ?? {};
  const okUser = String(username ?? '') === config.adminUsername;
  const okPassword = verifyPassword(String(password ?? ''), config.adminPasswordHash);
  if (!okUser || !okPassword) throw manager.httpError(401, 'الاسم أو كلمة السر غلط.');
  const { token, expiresAt } = issueAdminToken();
  logger.info('admin logged in');
  res.json({ token, expiresAt });
});

function adminAuth(req, res, next) {
  const token = req.get('x-admin-token');
  if (!checkAdminToken(token)) {
    return res.status(401).json({ error: 'admin', message: 'محتاج تسجل دخول تاني.' });
  }
  return next();
}

app.post('/api/admin/logout', adminAuth, (req, res) => {
  revokeAdminToken(req.get('x-admin-token'));
  res.json({ ok: true });
});

app.get('/api/admin/sessions', adminAuth, async (req, res) => {
  const sessions = await manager.adminSessions();
  res.json({ sessions, running: manager.runningCount(), maxSessions: config.maxSessions });
});

app.post('/api/admin/block', adminAuth, async (req, res) => {
  const row = await manager.adminSetBlocked(onlyDigits(req.body?.number), true);
  res.json({ ok: true, session: { number: row.number, blocked: row.blocked } });
});

app.post('/api/admin/unblock', adminAuth, async (req, res) => {
  const row = await manager.adminSetBlocked(onlyDigits(req.body?.number), false);
  res.json({ ok: true, session: { number: row.number, blocked: row.blocked } });
});

app.post('/api/admin/disconnect', adminAuth, async (req, res) => {
  const number = onlyDigits(req.body?.number);
  if (!manager.isPhone(number)) throw manager.httpError(400, 'الرقم مش صح.');
  await manager.resetSession(number);
  res.json({ ok: true });
});

app.use((req, res) => {
  res.status(404).json({ error: 'not_found', message: 'مفيش حاجة بالاسم ده.' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = Number(err.status) || 500;
  const ours = err.expose === true;
  if (status >= 500) logger.error({ err: err.message, path: req.path }, 'request failed');
  res.status(status).json({
    error: ours ? 'request' : 'server',
    message: ours ? err.message : 'حصلت مشكلة في السيرفر. جرب تاني.',
  });
});

// كل خطوة في التشغيل ليها اسم، عشان لو وقعت تعرف هي فين بالظبط.
let startupStep = 'boot';

/** بيلخّص أي خطأ: الرسالة + حقول Postgres المهمة، من غير أي سر. */
function describeError(err) {
  if (!err || typeof err !== 'object') return { message: String(err), extra: '', stack: '' };
  const keys = ['code', 'severity', 'detail', 'hint', 'where', 'table', 'column', 'routine', 'errno', 'syscall'];
  const parts = [];
  const details = {};
  for (const key of keys) {
    if (err[key] !== undefined && err[key] !== null && err[key] !== '') {
      details[key] = String(err[key]);
      parts.push(`${key}=${err[key]}`);
    }
  }
  return {
    message: err.message || String(err),
    extra: parts.length ? ` | ${parts.join(' ')}` : '',
    stack: typeof err.stack === 'string' ? err.stack : '',
    ...details,
  };
}

function listen() {
  return new Promise((resolve, reject) => {
    const server = app.listen(config.port, '0.0.0.0', () => resolve(server));
    server.on('error', reject);
  });
}

async function connectDatabase(attempts = 3) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await initDb();
      return;
    } catch (err) {
      const details = describeError(err);
      logger.error(
        `postgres attempt ${attempt}/${attempts} failed: ${details.message}${details.extra}`,
      );
      if (attempt === attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
}

async function main() {
  // نسخة واتساب بتتجاب قبل أي جلسة تفتح. لو الشبكة وقعت بنكمل بالنسخة
  // اللي جوه المكتبة، وده بيبان في /healthz.
  startupStep = 'whatsapp-version';
  await manager.resolveWaVersion().catch((err) => {
    logger.warn(`could not resolve the WhatsApp version: ${err.message}`);
  });

  startupStep = 'database';
  logger.info(
    `startup: connecting to postgres (${connectionInfo.sslMode}, host ${connectionInfo.host}, `
      + `certificate verified: ${connectionInfo.verified})`,
  );
  if (!connectionInfo.verified) {
    logger.warn(
      'database certificate is NOT verified: set DATABASE_SSL_VERIFY=true before other people use this server',
    );
  }
  await connectDatabase();

  startupStep = 'http';
  await listen();
  logger.info(
    `startup: http server on port ${config.port} (ffmpeg: ${ffmpegReady} at ${ffmpegPath()}, max sessions: ${config.maxSessions})`,
  );

  startupStep = 'sessions';
  const restored = await manager.restoreSessions().catch((err) => {
    const details = describeError(err);
    logger.error(`could not restore sessions: ${details.message}${details.extra}`);
    return 0;
  });
  logger.info(`startup: restored ${restored} session(s)`);
  startupStep = 'running';
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  await manager.stopAllSessions().catch(() => {});
  await closeDb();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

main().catch((err) => {
  const details = describeError(err);
  const line = `[fatal] startup failed at step "${startupStep}": ${details.message}${details.extra}`;
  logger.error({ err: details }, line);
  // سطر عادي كمان، عشان يبان في أي عارض لوجات حتى لو مش بيفك الـ JSON.
  process.stderr.write(`\n${line}\n`);
  if (details.stack) process.stderr.write(`${details.stack}\n`);
  process.exit(1);
});
