// معالج الرسايل. كل جلسة (رقم) ليها معالجها وحده: حدود المعدل والحالة
// بتاعة التحويل منفصلة، والأرقام اللي بتتكلم الجلسة دي بتتسجل باسمها هي.

import { downloadMediaMessage, normalizeMessageContent } from '@whiskeysockets/baileys';
import { config } from './config.js';
import { bumpSessionStats, recordEvent, touchUser } from './db.js';
import { logger } from './logger.js';
import { RateLimiter } from './rateLimiter.js';
import { imageToSticker, videoToSticker, StickerError } from './sticker.js';
import { extractSoundTrack } from './soundAudio.js';
import { sendSoundSticker } from './soundSticker.js';

const VIDEO_MIMES = new Set(['video/mp4', 'video/3gpp', 'video/quicktime', 'video/webm']);
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const MSG = {
  unsupported: 'الملف ده مش مدعوم. ابعت فيديو أو صورة بس 🙏',
  tooBig: `الملف كبير قوي. أقصى حجم ${Math.round(config.maxFileBytes / 1024 / 1024)} ميجا.`,
  rate: 'براحة شوية 😅 استنى دقيقة وجرب تاني.',
  failed: 'معرفتش أحول الملف ده. جرب فيديو تاني.',
  noFfmpeg: 'السيرفر مش متظبط (ffmpeg ناقص). كلم المطور.',
  timeout: 'التحويل أخد وقت طويل وتوقف. جرب فيديو أقصر.',
  busy: 'لسه بحول حاجة تانية ليك، استنى لحظة.',
};

const digitsOf = (jid) => String(jid ?? '').split('@')[0].split(':')[0].replace(/\D/g, '');

/** كل أشكال الرقم اللي بنشوفها للمرسل. */
function senderIds(key) {
  return [key.participant, key.participantAlt, key.remoteJid, key.remoteJidAlt]
    .filter(Boolean)
    .map(digitsOf)
    .filter(Boolean);
}

function botIds(sock) {
  return [sock.user?.id, sock.user?.lid].filter(Boolean).map(digitsOf);
}

function isOwnChat(sock, key) {
  const own = botIds(sock);
  return [key.remoteJid, key.remoteJidAlt].filter(Boolean).map(digitsOf).some((d) => own.includes(d));
}

/** في الجروبات: بنرد بس لما حد يذكرنا أو يرد علينا. */
function addressedToBot(sock, content) {
  const ctx =
    content?.videoMessage?.contextInfo ||
    content?.imageMessage?.contextInfo ||
    content?.extendedTextMessage?.contextInfo;
  if (!ctx) return false;
  const own = botIds(sock);
  const mentioned = (ctx.mentionedJid ?? []).map(digitsOf).some((d) => own.includes(d));
  const repliedToBot = ctx.participant && own.includes(digitsOf(ctx.participant));
  return mentioned || Boolean(repliedToBot);
}

function pickMedia(content) {
  if (content?.videoMessage) return { kind: 'video', media: content.videoMessage };
  if (content?.imageMessage) return { kind: 'image', media: content.imageMessage };
  return null;
}

async function reply(sock, msg, payload) {
  await sock.sendMessage(msg.key.remoteJid, payload, { quoted: msg });
}

async function handleOne({ sessionNumber, limiter, busy }, sock, msg) {
  const key = msg.key;
  // سطر تشخيص: بيورينا كل رسالة وصلت البوت، وإيه نوعها.
  logger.info(
    {
      sessionNumber,
      jid: key?.remoteJid,
      alt: key?.remoteJidAlt,
      fromMe: key?.fromMe,
      types: msg?.message ? Object.keys(normalizeMessageContent(msg.message) ?? msg.message) : [],
    },
    'message received',
  );
  if (!key?.remoteJid || !msg.message) return;
  if (key.remoteJid === 'status@broadcast' || key.remoteJid.endsWith('@newsletter')) return;
  if (key.fromMe && !isOwnChat(sock, key)) return; // رسايلنا الخارجة مش بنعالجها

  const content = normalizeMessageContent(msg.message);

  // في الجروب بنرد بس لما حد يذكرنا أو يرد علينا، والرسالة دي هي اللي بتسجل الرقم.
  const isGroup = key.remoteJid.endsWith('@g.us');
  if (isGroup && !addressedToBot(sock, content)) return;

  // في الجروب المرسل هو المشارك، وفي الشات الخاص هو الشات نفسه.
  const senderKey = senderIds(key)[0] || digitsOf(key.remoteJid);
  if (!senderKey) return;

  // كل رقم بيكلم الجلسة دي بيتسجل في الداتابيز باسمها، والمحظور بنسكت عليه.
  if (!key.fromMe) {
    const gate = await touchUser(sessionNumber, senderKey);
    if (!gate.allowed) {
      logger.info({ sessionNumber, sender: senderKey }, 'blocked sender ignored');
      return;
    }
    if (gate.isNew) {
      logger.info({ sessionNumber, sender: senderKey }, 'new user registered');
      void recordEvent(sessionNumber, 'user_new', `رقم جديد اتسجل: ${senderKey}`);
    }
    void bumpSessionStats(sessionNumber, { messages: 1 });
  }

  const found = pickMedia(content);
  if (!found) return;
  if (!limiter.allow(senderKey)) {
    logger.info({ sessionNumber }, 'rate limit hit');
    await reply(sock, msg, { text: MSG.rate });
    return;
  }
  if (busy.has(senderKey)) {
    await reply(sock, msg, { text: MSG.busy });
    return;
  }

  const { kind, media } = found;
  const mime = String(media.mimetype ?? '').split(';')[0].trim().toLowerCase();
  const allowedMimes = kind === 'video' ? VIDEO_MIMES : IMAGE_MIMES;
  if (!allowedMimes.has(mime)) {
    logger.info({ sessionNumber, kind }, 'unsupported mime type');
    await reply(sock, msg, { text: MSG.unsupported });
    return;
  }
  const declaredSize = Number(media.fileLength ?? 0);
  if (declaredSize > config.maxFileBytes) {
    logger.info({ sessionNumber, kind }, 'file over size cap');
    await reply(sock, msg, { text: MSG.tooBig });
    return;
  }

  busy.add(senderKey);
  try {
    const buffer = await downloadMediaMessage(
      msg,
      'buffer',
      {},
      { logger: logger.child({ module: 'media' }, { level: 'silent' }), reuploadRequest: sock.updateMediaMessage },
    );
    if (buffer.length > config.maxFileBytes) {
      await reply(sock, msg, { text: MSG.tooBig });
      return;
    }
    const webp = kind === 'video' ? await videoToSticker(buffer) : await imageToSticker(buffer);

    const audio = config.soundSticker && kind === 'video'
      ? await extractSoundTrack(buffer).catch((err) => {
        logger.warn({ err: err.message }, 'no sound track, sending a silent sticker');
        return null;
      })
      : null;

    if (audio) {
      await sendSoundSticker(sock, msg.key.remoteJid, { sticker: webp, audio: audio.buffer, quoted: msg });
    } else {
      await reply(sock, msg, { sticker: webp });
    }
    logger.info({ sessionNumber, kind, outBytes: webp.length, sound: Boolean(audio) }, 'sticker sent');
    void recordEvent(
      sessionNumber,
      'sticker',
      `${kind === 'video' ? 'ستيكر فيديو' : 'ستيكر صورة'}${audio ? ' بصوت' : ''} - ${Math.round(webp.length / 1024)} كيلو`,
      { kind, outBytes: webp.length, sound: Boolean(audio) },
    );
    void bumpSessionStats(sessionNumber, { stickers: 1 });
  } catch (err) {
    logger.error(
      { sessionNumber, kind, code: err instanceof StickerError ? err.code : 'OTHER', err: err.message },
      'conversion failed',
    );
    const text =
      err instanceof StickerError && err.code === 'NO_FFMPEG'
        ? MSG.noFfmpeg
        : err instanceof StickerError && err.code === 'TIMEOUT'
          ? MSG.timeout
          : MSG.failed;
    await reply(sock, msg, { text }).catch(() => {});
  } finally {
    busy.delete(senderKey);
  }
}

/** معالج مستقل لكل جلسة، ومعاه stop عشان يتقفل مع الجلسة. */
export function createMessageHandler(sessionNumber) {
  const limiter = new RateLimiter(config.rateLimitMax, config.rateLimitWindowMs);
  const busy = new Set();
  const context = { sessionNumber, limiter, busy };

  const handler = (sock, upsert) => {
    // 'append' = رسايل قديمة راجعة من الهيستوري أو رسايلنا، مش رسايل جديدة.
    if (upsert.type && upsert.type !== 'notify') return;
    for (const msg of upsert.messages) {
      handleOne(context, sock, msg).catch((err) =>
        logger.error({ sessionNumber, err: err.message }, 'handler error'),
      );
    }
  };

  handler.stop = () => limiter.stop();
  return handler;
}
