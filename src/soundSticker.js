// Sends a WhatsApp "sound sticker": the normal animated sticker plus an audio
// track inside the same message, so the recipient taps the sound icon to play it.
//
// Wire shape, as captured from real WhatsApp clients (Baileys issue #2932, and a
// sticker from another bot that really plays):
//
//   Message
//     audioStickerMessage = 134 (FutureProofMessage)
//       message = 1 (Message)
//         stickerMessage = 26 (StickerMessage)
//           ...the usual sticker fields...
//           audioMessage = 26 (AudioMessage)
//
// Baileys 7.2.0 already knows both fields, so nothing here patches protobuf.
// The one trick is the prototype: relayMessage() picks the stanza type and
// mediatype by property lookup (message.stickerMessage), while protobuf only
// serialises own properties. Putting stickerMessage on the prototype and
// audioStickerMessage on the object gives the stanza a media/sticker tag while
// the encoded payload holds field 134 and no stray top-level sticker.
//
// The part that makes it actually play is in the sticker file itself: WhatsApp
// appends an EXIF chunk holding a JSON blob, and for a sound sticker that blob
// carries "sound-sha256", the base64 SHA-256 of the Ogg audio. A working sticker
// captured from another bot has it; without it the sound icon still appears but
// tapping it fails. attachStickerMetadata() writes that chunk.

import { createCipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  getContentType,
  jidNormalizedUser,
  normalizeMessageContent,
  prepareWAMessageMedia,
  proto,
} from '@whiskeysockets/baileys';

import { config } from './config.js';

export const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';
export const DEFAULT_STICKER_EMOJI = '\u{1F50A}'; // 🔊, what the reference sticker uses

// Accepts either the object from extractSoundTrack or a bare Ogg buffer.
const normaliseAudio = (audio) => {
  if (!audio) return null;
  if (Buffer.isBuffer(audio)) return { buffer: audio, seconds: null, waveform: null };
  if (Buffer.isBuffer(audio.buffer)) {
    return { buffer: audio.buffer, seconds: audio.seconds ?? null, waveform: audio.waveform ?? null };
  }
  return null;
};

const mediaOptions = (sock) => ({
  upload: sock.waUploadToServer,
  logger: sock.logger,
  mediaUploadTimeoutMs: 60000,
});

const SIDECAR_CHUNK_BYTES = 65536;
const SIDECAR_MAC_BYTES = 10;
const EXIF_CHUNK = 'EXIF';
const WA_TIFF_TAG = 0x5741; // "WA", the tag WhatsApp puts its JSON under
// VP8X feature flags. A reader decides which chunks exist from these, so an EXIF
// chunk in a file whose EXIF bit is clear is skipped as if it were not there.
const VP8X_FLAG_EXIF = 0x08;

// ---------------------------------------------------------------------------
// Sticker metadata (the EXIF chunk)
// ---------------------------------------------------------------------------

const asBuffer = (buffer) => (Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));

const isWebp = (buf) =>
  buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';

/** Turns the VP8X "this file has an EXIF chunk" bit on or off. */
const setExifFlag = (buf, on) => {
  if (!isWebp(buf)) return buf;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (fourcc === 'VP8X' && data < buf.length) {
      if (on) buf[data] |= VP8X_FLAG_EXIF;
      else buf[data] &= ~VP8X_FLAG_EXIF;
      return buf;
    }
    offset = data + size + (size & 1);
  }
  return buf;
};

/** True when the VP8X header says the file carries an EXIF chunk. */
export const declaresExif = (buffer) => {
  const buf = asBuffer(buffer);
  if (!isWebp(buf)) return false;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (fourcc === 'VP8X' && data < buf.length) return (buf[data] & VP8X_FLAG_EXIF) !== 0;
    offset = data + size + (size & 1);
  }
  return false;
};

/** Drops any EXIF chunk already in the file, so ours is the only one. */
export const stripExifChunk = (buffer) => {
  const buf = asBuffer(buffer);
  if (!isWebp(buf)) return buf;

  const parts = [buf.subarray(0, 12)];
  let offset = 12;
  let dropped = false;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const end = Math.min(buf.length, offset + 8 + size + (size & 1));
    if (fourcc === EXIF_CHUNK) dropped = true;
    else parts.push(buf.subarray(offset, end));
    offset = end;
  }
  if (!dropped) return buf;

  const out = Buffer.concat(parts);
  out.writeUInt32LE(out.length - 8, 4);
  setExifFlag(out, false);
  return out;
};

/**
 * The TIFF block inside the EXIF chunk: big-endian header, one IFD entry tagged
 * "WA" holding the JSON as an undefined-type blob.
 */
export const buildStickerExif = ({ soundSha256, emojis = [], packId, packName, publisher } = {}) => {
  const meta = {
    'sticker-pack-id': packId,
    'sticker-pack-name': packName,
    'sticker-pack-publisher': publisher,
    emojis,
  };
  if (soundSha256) meta['sound-sha256'] = soundSha256;

  const json = Buffer.from(JSON.stringify(meta), 'utf8');
  const tiff = Buffer.alloc(26 + json.length);
  tiff.write('MM', 0, 'ascii');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4); // IFD0 sits right after the header
  tiff.writeUInt16BE(1, 8); // one entry
  tiff.writeUInt16BE(WA_TIFF_TAG, 10);
  tiff.writeUInt16BE(7, 12); // UNDEFINED
  tiff.writeUInt32BE(json.length, 14);
  tiff.writeUInt32BE(26, 18); // value offset
  tiff.writeUInt32BE(0, 22); // no next IFD
  json.copy(tiff, 26);
  return tiff;
};

/** Reads the JSON back out. Used by the tests, and handy when debugging a file. */
export const readStickerExif = (buffer) => {
  const buf = asBuffer(buffer);
  if (!isWebp(buf)) return null;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (fourcc === EXIF_CHUNK && data + 26 <= buf.length) {
      const count = buf.readUInt16BE(data + 8);
      const tag = buf.readUInt16BE(data + 10);
      const length = buf.readUInt32BE(data + 14);
      const at = buf.readUInt32BE(data + 18);
      if (count >= 1 && tag === WA_TIFF_TAG && data + at + length <= buf.length) {
        try {
          return JSON.parse(buf.toString('utf8', data + at, data + at + length));
        } catch {
          return null;
        }
      }
    }
    offset = data + size + (size & 1);
  }
  return null;
};

/**
 * Appends the metadata chunk and sets the VP8X flag that announces it.
 * imageLength is where the image ends and the metadata begins, which is what the
 * message's firstFrameLength wants.
 */
export const attachStickerMetadata = (buffer, meta = {}) => {
  const image = stripExifChunk(buffer);
  const tiff = buildStickerExif(meta);

  const chunk = Buffer.alloc(8 + tiff.length + (tiff.length & 1));
  chunk.write(EXIF_CHUNK, 0, 'ascii');
  chunk.writeUInt32LE(tiff.length, 4);
  tiff.copy(chunk, 8);

  const out = Buffer.concat([image, chunk]);
  out.writeUInt32LE(out.length - 8, 4); // RIFF size covers the new chunk
  // Without this the chunk is there but the client skips it: the VP8X header
  // has to say the file contains EXIF, which is what a real sound sticker does.
  setExifFlag(out, true);
  return { buffer: out, imageLength: image.length };
};

// ---------------------------------------------------------------------------
// Sidecars: 10 byte MACs keyed off the message's own mediaKey
// ---------------------------------------------------------------------------

/** Rebuilds the ciphertext Baileys uploaded, or null if it does not match. */
const mediaCipher = (plaintext, mediaKey, fileEncSha256, hkdfInfo) => {
  if (!plaintext || !mediaKey || !fileEncSha256) return null;

  const expanded = Buffer.from(hkdfSync('sha256', asBuffer(mediaKey), Buffer.alloc(32),
    Buffer.from(hkdfInfo), 112));
  const iv = expanded.subarray(0, 16);
  const cipherKey = expanded.subarray(16, 48);
  const macKey = expanded.subarray(48, 80);

  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const trailer = createHmac('sha256', macKey).update(iv).update(ciphertext).digest()
    .subarray(0, SIDECAR_MAC_BYTES);
  const encrypted = Buffer.concat([ciphertext, trailer]);

  if (!createHash('sha256').update(encrypted).digest().equals(asBuffer(fileEncSha256))) return null;
  return { ciphertext, iv, macKey };
};

/**
 * One 10 byte MAC per 64 KB chunk of ciphertext, for range fetches.
 *
 * A working sound sticker from another bot has no streamingSidecar at all, so
 * this is off unless SOUND_STICKER_SIDECAR=1 asks for it.
 */
export const buildStreamingSidecar = (plaintext, mediaKey, fileEncSha256) => {
  const cipher = mediaCipher(plaintext, mediaKey, fileEncSha256, 'WhatsApp Audio Keys');
  if (!cipher) return null;

  const { ciphertext, iv, macKey } = cipher;
  const macs = [];
  for (let offset = 0; offset < ciphertext.length; offset += SIDECAR_CHUNK_BYTES) {
    const chunk = ciphertext.subarray(offset, offset + SIDECAR_CHUNK_BYTES);
    const previous = offset === 0 ? iv : ciphertext.subarray(offset - 16, offset);
    macs.push(createHmac('sha256', macKey).update(previous).update(chunk).digest()
      .subarray(0, SIDECAR_MAC_BYTES));
  }
  return Buffer.concat(macs);
};

/**
 * The sticker's firstFrameSidecar: one 10 byte MAC over the image part of the
 * ciphertext, i.e. everything before the appended metadata.
 *
 * The formula is inferred, not confirmed against a real one, which is why it is
 * off unless SOUND_STICKER_FIRSTFRAME=1 asks for it. Plain stickers carry no
 * first frame at all and still display, so leaving it out is safe.
 */
export const buildFirstFrameSidecar = (plaintext, imageLength, mediaKey, fileEncSha256) => {
  if (!imageLength) return null;
  const cipher = mediaCipher(plaintext, mediaKey, fileEncSha256, 'WhatsApp Image Keys');
  if (!cipher) return null;

  const { ciphertext, iv, macKey } = cipher;
  const firstFrame = ciphertext.subarray(0, Math.min(imageLength, ciphertext.length));
  return createHmac('sha256', macKey).update(iv).update(firstFrame).digest()
    .subarray(0, SIDECAR_MAC_BYTES);
};

// ---------------------------------------------------------------------------
// Message
// ---------------------------------------------------------------------------

/** What Baileys attaches to an ordinary send. */
const newMessageContextInfo = () => ({ messageSecret: randomBytes(32) });

/** Pixel size straight out of the WebP header, so the message carries real numbers. */
export const webpSize = (buffer) => {
  const buf = asBuffer(buffer);
  if (buf.length < 16 || !isWebp(buf)) return null;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const fourcc = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (fourcc === 'VP8X' && data + 10 <= buf.length) {
      return {
        width: 1 + (buf[data + 4] | (buf[data + 5] << 8) | (buf[data + 6] << 16)),
        height: 1 + (buf[data + 7] | (buf[data + 8] << 8) | (buf[data + 9] << 16)),
      };
    }
    if (fourcc === 'VP8 ' && data + 10 <= buf.length) {
      return { width: buf.readUInt16LE(data + 6) & 0x3fff, height: buf.readUInt16LE(data + 8) & 0x3fff };
    }
    if (fourcc === 'VP8L' && data + 5 <= buf.length) {
      const bits = buf.readUInt32LE(data + 1);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    offset = data + size + (size & 1);
  }
  return null;
};

/** Animated WebP, i.e. one carrying an ANIM chunk. */
export const isAnimatedWebp = (buffer) => {
  const buf = asBuffer(buffer);
  return buf.length > 12 && isWebp(buf) && buf.includes('ANIM');
};

const quotedContextInfo = (jid, quoted, userJid) => {
  const participant = quoted.key.fromMe
    ? userJid
    : quoted.participant || quoted.key.participant || quoted.key.remoteJid;
  const quotedMsg = normalizeMessageContent(quoted.message);
  const msgType = getContentType(quotedMsg);
  if (!msgType) throw new Error('quoted message has no content');

  const stripped = proto.Message.create({ [msgType]: quotedMsg[msgType] });
  const content = stripped[msgType];
  if (content && typeof content === 'object' && 'contextInfo' in content) delete content.contextInfo;

  const contextInfo = {
    participant: jidNormalizedUser(participant),
    stanzaId: quoted.key.id,
    quotedMessage: stripped,
  };
  if (jid !== quoted.key.remoteJid) contextInfo.remoteJid = quoted.key.remoteJid;
  return contextInfo;
};

const packDefaults = () => ({
  packId: config.packId,
  packName: config.packName,
  publisher: config.packPublisher,
});

/**
 * Assembles the message. Uploads both media, so this hits the network.
 *
 * @param sock    connected Baileys socket
 * @param jid     destination
 * @param sticker WebP buffer (animated for a sound sticker)
 * @param audio   Ogg/Opus object from extractSoundTrack(); null sends a plain sticker
 * @param quoted  optional WAMessage to reply to
 */
export async function buildSoundStickerMessage(sock, { sticker, audio, quoted, jid }) {
  const sound = normaliseAudio(audio);

  if (!sound) {
    const { stickerMessage } = await prepareWAMessageMedia({
      sticker,
      isAnimated: isAnimatedWebp(sticker),
      ...(webpSize(sticker) || {}),
    }, mediaOptions(sock));
    stickerMessage.stickerSentTs = Date.now();
    if (quoted) stickerMessage.contextInfo = quotedContextInfo(jid, quoted, sock.user?.id);
    return { stickerMessage, messageContextInfo: newMessageContextInfo() };
  }

  const emoji = config.soundStickerEmoji || DEFAULT_STICKER_EMOJI;
  const soundSha256 = createHash('sha256').update(sound.buffer).digest('base64');

  // The metadata chunk is what tells the client which audio belongs to this
  // sticker. It has to be in the bytes that get uploaded, so it goes on before.
  const withMeta = !config.soundStickerExif
    ? { buffer: sticker, imageLength: null }
    : attachStickerMetadata(sticker, { soundSha256, emojis: [emoji], ...packDefaults() });

  const [{ stickerMessage }, { audioMessage }] = await Promise.all([
    prepareWAMessageMedia({
      sticker: withMeta.buffer,
      isAnimated: isAnimatedWebp(withMeta.buffer),
    }, mediaOptions(sock)),
    // no ptt: real sound stickers carry no ptt field at all.
    prepareWAMessageMedia({
      audio: sound.buffer,
      mimetype: AUDIO_MIMETYPE,
      ...(sound.seconds ? { seconds: sound.seconds } : {}),
    }, mediaOptions(sock)),
  ]);

  stickerMessage.stickerSentTs = Date.now();
  stickerMessage.emojis = emoji;
  if (config.soundStickerFlags) {
    stickerMessage.premium = 0;
    stickerMessage.isAvatar = false;
    stickerMessage.isAiSticker = false;
    stickerMessage.isLottie = false;
  }

  if (config.soundStickerSidecar) {
    const sidecar = buildStreamingSidecar(sound.buffer, audioMessage.mediaKey, audioMessage.fileEncSha256);
    if (sidecar) audioMessage.streamingSidecar = sidecar;
  }

  if (config.soundStickerFirstFrame && withMeta.imageLength) {
    const sidecar = buildFirstFrameSidecar(withMeta.buffer, withMeta.imageLength,
      stickerMessage.mediaKey, stickerMessage.fileEncSha256);
    if (sidecar) {
      stickerMessage.firstFrameLength = withMeta.imageLength;
      stickerMessage.firstFrameSidecar = sidecar;
    }
  }

  if (config.soundStickerWaveform && sound.waveform) {
    audioMessage.waveform = sound.waveform;
  }

  stickerMessage.audioMessage = audioMessage;
  if (quoted) stickerMessage.contextInfo = quotedContextInfo(jid, quoted, sock.user?.id);

  const inner = { stickerMessage };
  const message = Object.create(inner);
  // Baileys puts this on every normal send and every captured sound sticker has
  // it, so the message is not the odd one out on the wire.
  message.messageContextInfo = newMessageContextInfo();
  message.audioStickerMessage = { message: inner };
  return message;
}

/**
 * Sends it. Pass audio: null to fall back to the ordinary silent sticker.
 */
export async function sendSoundSticker(sock, jid, { sticker, audio = null, quoted, messageId } = {}) {
  const message = await buildSoundStickerMessage(sock, { sticker, audio, quoted, jid });

  // SOUND_STICKER_DEBUG=1 keeps the exact clip that went out, so a playback
  // complaint can be checked with ffprobe instead of guesswork.
  const sound = normaliseAudio(audio);
  if (config.soundStickerDebug && sound?.buffer) {
    const file = path.join(tmpdir(), `sound-sticker-debug-${Date.now()}.ogg`);
    await writeFile(file, sound.buffer);
    sock.logger?.info({ file, bytes: sound.buffer.length }, 'sound sticker clip written for debugging');
  }

  await sock.relayMessage(jid, message, { messageId });
  return message;
}
