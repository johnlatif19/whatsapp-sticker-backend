// كل الإعدادات من الـ .env في مكان واحد. القيم الافتراضية هي اللي اشتغلت
// على موبايله، فمش محتاج يغير حاجة غير DATABASE_URL وإعدادات الأدمن.

import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const text = (value, fallback = '') => {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed || fallback;
};

const positive = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const flag = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on', 'y'].includes(String(value).trim().toLowerCase());
};

// زي flag بالظبط، بس لو المتغير مش موجود بيرجع null معناها "اختار بنفسك".
const optionalFlag = (value) => {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  return ['1', 'true', 'yes', 'on', 'y'].includes(String(value).trim().toLowerCase());
};

export const config = {
  // السيرفر
  port: Math.round(positive(process.env.PORT, 3000)),
  maxSessions: Math.round(positive(process.env.MAX_SESSIONS, 5)),
  pendingSessionMinutes: Math.round(positive(process.env.PENDING_SESSION_MINUTES, 10)),
  adminUsername: text(process.env.ADMIN_USERNAME),
  adminPasswordHash: text(process.env.ADMIN_PASSWORD_HASH),
  corsOrigins: String(process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  logLevel: text(process.env.LOG_LEVEL, 'info'),
  baileysLogLevel: text(process.env.BAILEYS_LOG_LEVEL, 'warn'),

  // قاعدة البيانات
  databaseUrl: text(process.env.DATABASE_URL),
  databaseSsl: flag(process.env.DATABASE_SSL, false),
  // التحقق من شهادة السيرفر (verify-full). null = اختار بنفسك:
  // داتابيز Neon بتتحقق افتراضيًا، وأي هوست تاني بيقبل الشهادة زي الأول.
  // true = تحقق دايمًا، false = متتحققش (للداتابيز المحلية).
  databaseSslVerify: optionalFlag(process.env.DATABASE_SSL_VERIFY),

  // واتساب
  pairCooldownMs: Math.round(positive(process.env.PAIR_COOLDOWN_SECONDS, 45)) * 1000,
  pairsPerNumberPerHour: Math.round(positive(process.env.PAIRS_PER_NUMBER_PER_HOUR, 5)),

  // التحويل
  maxFileBytes: Math.round(positive(process.env.MAX_FILE_MB, 16)) * 1024 * 1024,
  rateLimitMax: Math.round(positive(process.env.RATE_LIMIT_MAX, 6)),
  rateLimitWindowMs: Math.round(positive(process.env.RATE_LIMIT_WINDOW_SECONDS, 60)) * 1000,
  ffmpegTimeoutMs: Math.round(positive(process.env.FFMPEG_TIMEOUT_SECONDS, 90)) * 1000,
  maxStickerSeconds: positive(process.env.MAX_STICKER_SECONDS, 3),
  maxStickerBytes: Math.round(positive(process.env.MAX_STICKER_KB, 300)) * 1024,

  // الستيكر بالصوت (الإعدادات اللي اشتغلت على تليفونه)
  soundSticker: flag(process.env.SOUND_STICKER, true),
  soundStickerMaxSeconds: positive(process.env.SOUND_STICKER_MAX_SECONDS, 10),
  soundStickerFirstFrame: flag(process.env.SOUND_STICKER_FIRSTFRAME, true),
  soundStickerSidecar: flag(process.env.SOUND_STICKER_SIDECAR, false),
  soundStickerExif: !flag(process.env.SOUND_STICKER_NO_EXIF, false),
  soundStickerFlags: !flag(process.env.SOUND_STICKER_NO_FLAGS, false),
  soundStickerWaveform: !flag(process.env.SOUND_STICKER_NO_WAVEFORM, false),
  soundStickerDebug: flag(process.env.SOUND_STICKER_DEBUG, false),
  soundStickerEmoji: text(process.env.SOUND_STICKER_EMOJI, '\u{1F50A}'),
  packId: text(process.env.SOUND_STICKER_PACK_ID, 'com.stickerbot.sound'),
  packName: text(process.env.SOUND_STICKER_PACK_NAME, 'John Latif'),
  packPublisher: text(process.env.SOUND_STICKER_PACK_PUBLISHER, 'John Latif'),
};
