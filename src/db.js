// كل حاجة في Postgres: الجلسات (كل رقم لوحده)، مفاتيح واتساب بتاعة كل جلسة،
// الأرقام اللي بتكلم كل جلسة، وسجل أحداث لكل جلسة.
//
// كل جدول فيه session_number، فمفيش استعلام واحد بيقدر يشوف بيانات جلسة تانية
// من غير ما يطلبها بالرقم.

import pg from 'pg';
import { config } from './config.js';
import { logger } from './logger.js';

const { Pool } = pg;

// ---------------------------------------------------------------------------
// الاتصال: SSL بيتحدد من الرابط نفسه. مش بنفترض إن DATABASE_SSL=false معناها
// إن الداتابيز محلية، لأن Neon وRailway بيفرضوا SSL على الرابط العام.
// ---------------------------------------------------------------------------

/** بنشيل sslmode من الرابط عشان نتحكم في SSL من مكان واحد ومن غير تحذيرات pg. */
function stripSslParams(url) {
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('ssl');
    return parsed.toString();
  } catch {
    return url;
  }
}

function sslPlan() {
  let host = '';
  let sslmode = '';
  try {
    const parsed = new URL(config.databaseUrl);
    host = parsed.hostname;
    sslmode = (parsed.searchParams.get('sslmode') || '').toLowerCase();
  } catch {
    // رابط مش قياسي، هنكمل بالإعدادات اليدوية
  }

  const internal =
    !host ||
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === 'postgres' ||
    host.endsWith('.railway.internal') ||
    host.endsWith('.internal');

  // داتابيز Neon شهادتها من CA عام، فالتحقق منها بيشتغل من غير أي إعداد.
  // فبنخلي التحقق هو الافتراضي عليها، وبنقبل الشهادة من غير تحقق على أي هوست
  // تاني إلا لو DATABASE_SSL_VERIFY=true اتحدد صريح.
  const isNeon = /(^|\.)neon\.tech$/i.test(host);
  const setting = config.databaseSslVerify; // true | false | null
  const verify = setting === null ? isNeon : setting;
  const source =
    setting === null ? (isNeon ? 'auto: neon host' : 'auto: other host') : 'DATABASE_SSL_VERIFY';

  const withSsl = (label) => ({
    ssl: { rejectUnauthorized: verify },
    label: verify ? `${label} + verify-full` : `${label} (certificate not verified)`,
    host,
    verify,
    source,
  });

  if (config.databaseSsl) {
    return withSsl('ssl (DATABASE_SSL=true)');
  }
  if (sslmode === 'disable') {
    return { ssl: false, label: 'no ssl (sslmode=disable)', host, verify: false, source };
  }
  if (sslmode) {
    return withSsl(`ssl (sslmode=${sslmode})`);
  }

  return internal
    ? { ssl: false, label: 'no ssl (internal host)', host, verify: false, source }
    : withSsl('ssl (managed host)');
}

const plan = sslPlan();

/** بيتطبع في اللوج عشان تعرف اتصلت إزاي، من غير الرابط ولا الباسورد. */
export const connectionInfo = {
  sslMode: plan.label,
  host: plan.host || '(unknown)',
  verified: Boolean(plan.verify),
  source: plan.source ?? null,
};

export const pool = new Pool({
  connectionString: stripSslParams(config.databaseUrl),
  ssl: plan.ssl,
  max: 8,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 15_000,
});

pool.on('error', (err) => {
  logger.error({ err: err.message }, 'postgres pool error');
});

const SCHEMA = `
create table if not exists public.bot_sessions (
  number        text primary key,
  token_hash    text,
  created_at    timestamptz not null default now(),
  paired_at     timestamptz,
  last_seen_at  timestamptz not null default now(),
  message_count integer not null default 0,
  sticker_count integer not null default 0,
  blocked       boolean not null default false
);

create table if not exists public.bot_session_creds (
  session_number text not null,
  id             text not null,
  data           jsonb not null,
  updated_at     timestamptz not null default now(),
  primary key (session_number, id)
);

create table if not exists public.bot_session_keys (
  session_number text not null,
  type           text not null,
  id             text not null,
  value          jsonb,
  updated_at     timestamptz not null default now(),
  primary key (session_number, type, id)
);

create table if not exists public.bot_session_users (
  session_number text not null,
  number         text not null,
  first_seen     timestamptz not null default now(),
  last_seen      timestamptz not null default now(),
  message_count  integer not null default 0,
  blocked        boolean not null default false,
  primary key (session_number, number)
);

create index if not exists bot_session_users_last_seen_idx
  on public.bot_session_users (session_number, last_seen desc);

create table if not exists public.bot_session_events (
  id             bigserial primary key,
  session_number text not null,
  ts             timestamptz not null default now(),
  kind           text not null,
  message        text,
  data           jsonb
);

create index if not exists bot_session_events_ts_idx
  on public.bot_session_events (session_number, ts desc);

create index if not exists bot_sessions_token_idx on public.bot_sessions (token_hash);
`;

// لو الجداول دي اتعملت بنسخة أقدم وناقصها عمود، بنضيفه بدل ما نكسر التشغيل.
// كل أمر لوحده، ولو مش مدعوم بنسجّل ونكمل.
const UPGRADES = [
  'alter table public.bot_sessions add column if not exists created_at timestamptz not null default now()',
  'alter table public.bot_sessions add column if not exists token_hash text',
  'alter table public.bot_sessions add column if not exists paired_at timestamptz',
  'alter table public.bot_sessions add column if not exists last_seen_at timestamptz not null default now()',
  'alter table public.bot_sessions add column if not exists message_count integer not null default 0',
  'alter table public.bot_sessions add column if not exists sticker_count integer not null default 0',
  'alter table public.bot_sessions add column if not exists blocked boolean not null default false',
  'alter table public.bot_session_users add column if not exists first_seen timestamptz not null default now()',
  'alter table public.bot_session_users add column if not exists last_seen timestamptz not null default now()',
  'alter table public.bot_session_users add column if not exists message_count integer not null default 0',
  'alter table public.bot_session_users add column if not exists blocked boolean not null default false',
];

export async function initDb() {
  await pool.query(SCHEMA);
  for (const statement of UPGRADES) {
    try {
      await pool.query(statement);
    } catch (err) {
      logger.warn(`schema upgrade skipped (${statement}): ${err.message}`);
    }
  }
  await pool.query(`delete from public.bot_session_events where ts < now() - interval '30 days'`);
  logger.info('postgres ready');
}

export async function closeDb() {
  await pool.end().catch(() => {});
}

// ---------------------------------------------------------------------------
// الجلسات
// ---------------------------------------------------------------------------

const SESSION_COLUMNS = `number, token_hash, created_at, paired_at, last_seen_at,
  message_count, sticker_count, blocked`;

const toSession = (row) => ({
  number: row.number,
  tokenHash: row.token_hash,
  createdAt: row.created_at,
  pairedAt: row.paired_at,
  lastSeenAt: row.last_seen_at,
  messageCount: row.message_count,
  stickerCount: row.sticker_count,
  blocked: row.blocked,
});

export async function getSession(number) {
  const { rows } = await pool.query(
    `select ${SESSION_COLUMNS} from public.bot_sessions where number = $1`,
    [number],
  );
  return rows.length ? toSession(rows[0]) : null;
}

export async function getSessionByTokenHash(tokenHash) {
  const { rows } = await pool.query(
    `select ${SESSION_COLUMNS} from public.bot_sessions where token_hash = $1`,
    [tokenHash],
  );
  return rows.length ? toSession(rows[0]) : null;
}

export async function upsertSession(number) {
  await pool.query(
    `insert into public.bot_sessions (number) values ($1) on conflict (number) do nothing`,
    [number],
  );
}

export async function setSessionToken(number, tokenHash) {
  await pool.query(
    `update public.bot_sessions set token_hash = $2, paired_at = now(), last_seen_at = now()
      where number = $1`,
    [number, tokenHash],
  );
}

export async function setSessionBlocked(number, blocked) {
  const { rows } = await pool.query(
    `insert into public.bot_sessions (number, blocked) values ($1, $2)
     on conflict (number) do update set blocked = excluded.blocked
     returning ${SESSION_COLUMNS}`,
    [number, Boolean(blocked)],
  );
  return rows.length ? toSession(rows[0]) : null;
}

export async function touchSession(number) {
  await pool.query('update public.bot_sessions set last_seen_at = now() where number = $1', [number]);
}

export async function bumpSessionStats(number, { messages = 0, stickers = 0 } = {}) {
  await pool.query(
    `update public.bot_sessions
        set message_count = message_count + $2,
            sticker_count = sticker_count + $3,
            last_seen_at = now()
      where number = $1`,
    [number, messages, stickers],
  );
}

/** الجلسات اللي ليها مفاتيح محفوظة، يعني مربوطة ومحتاجة تشتغل بعد أي restart. */
export async function listPairedSessionNumbers() {
  const { rows } = await pool.query(
    `select distinct c.session_number as number
       from public.bot_session_creds c
       join public.bot_sessions s on s.number = c.session_number
      where s.blocked = false`,
  );
  return rows.map((row) => row.number);
}

export async function listAllSessions() {
  const { rows } = await pool.query(
    `select ${SESSION_COLUMNS} from public.bot_sessions order by last_seen_at desc limit 200`,
  );
  return rows.map(toSession);
}

/**
 * بيمسح الربط بس (المفاتيح والتوكن) ويسيب الجلسة نفسها وأرقامها وأحداثها.
 * يعني صاحبها يقدر يربط تاني من الأول.
 */
export async function resetSession(number) {
  await pool.query('delete from public.bot_session_keys where session_number = $1', [number]);
  await pool.query('delete from public.bot_session_creds where session_number = $1', [number]);
  await pool.query(
    `update public.bot_sessions set token_hash = null, paired_at = null, last_seen_at = now()
      where number = $1`,
    [number],
  );
}

/** بيمسح الجلسة ومفاتيحها وأرقامها وأحداثها. */
export async function deleteSession(number) {
  await pool.query('delete from public.bot_session_keys where session_number = $1', [number]);
  await pool.query('delete from public.bot_session_creds where session_number = $1', [number]);
  await pool.query('delete from public.bot_session_users where session_number = $1', [number]);
  await pool.query('delete from public.bot_session_events where session_number = $1', [number]);
  await pool.query('delete from public.bot_sessions where number = $1', [number]);
}

// ---------------------------------------------------------------------------
// الأرقام اللي بتكلم كل جلسة
// ---------------------------------------------------------------------------

export async function touchUser(sessionNumber, number) {
  const { rows } = await pool.query(
    'select blocked from public.bot_session_users where session_number = $1 and number = $2',
    [sessionNumber, number],
  );
  if (rows.length === 0) {
    await pool.query(
      `insert into public.bot_session_users (session_number, number, message_count) values ($1, $2, 1)
       on conflict (session_number, number) do nothing`,
      [sessionNumber, number],
    );
    return { allowed: true, isNew: true };
  }
  if (rows[0].blocked) return { allowed: false, isNew: false };
  await pool.query(
    `update public.bot_session_users
        set last_seen = now(), message_count = message_count + 1
      where session_number = $1 and number = $2`,
    [sessionNumber, number],
  );
  return { allowed: true, isNew: false };
}

export async function listUsers(sessionNumber, limit = 20) {
  const { rows } = await pool.query(
    `select number, first_seen, last_seen, message_count, blocked
       from public.bot_session_users
      where session_number = $1
      order by last_seen desc
      limit $2`,
    [sessionNumber, Math.min(Math.max(Number(limit) || 20, 1), 100)],
  );
  return rows.map((row) => ({
    number: row.number,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    messageCount: row.message_count,
    blocked: row.blocked,
  }));
}

export async function countUsers(sessionNumber) {
  const { rows } = await pool.query(
    'select count(*)::int as n from public.bot_session_users where session_number = $1',
    [sessionNumber],
  );
  return rows[0]?.n ?? 0;
}

export async function setUserBlocked(sessionNumber, number, blocked) {
  const { rows } = await pool.query(
    `insert into public.bot_session_users (session_number, number, blocked) values ($1, $2, $3)
     on conflict (session_number, number) do update set blocked = excluded.blocked
     returning number, blocked`,
    [sessionNumber, number, Boolean(blocked)],
  );
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// الأحداث
// ---------------------------------------------------------------------------

export async function recordEvent(sessionNumber, kind, message, data = null) {
  try {
    await pool.query(
      'insert into public.bot_session_events (session_number, kind, message, data) values ($1, $2, $3, $4)',
      [sessionNumber, kind, message ?? null, data ? JSON.stringify(data) : null],
    );
  } catch (err) {
    logger.warn({ err: err.message, kind }, 'could not write event');
  }
}

export async function recentEvents(sessionNumber, limit = 8) {
  const { rows } = await pool.query(
    `select ts, kind, message from public.bot_session_events
      where session_number = $1 order by ts desc limit $2`,
    [sessionNumber, Math.min(Math.max(Number(limit) || 8, 1), 50)],
  );
  return rows.map((row) => ({ ts: row.ts, kind: row.kind, message: row.message }));
}
