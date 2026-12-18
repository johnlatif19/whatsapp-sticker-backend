// Pulls the sound track out of a video as Ogg/Opus, the only container
// WhatsApp plays inside a sound sticker.
//
// The ffmpeg flags matter:
//   -vn -map 0:a:0  without them a cover-art stream rides along with the audio
//                   and the sticker ends up silent, with no error anywhere
//   -ar 48000 -ac 1 WhatsApp uses 48 kHz mono
//   -c:a libopus    Opus, not Vorbis
//
// Length is not a playback limit. A sticker captured from another bot that plays
// fine on a real phone carries 18 seconds of audio, so the default here is
// generous (20 s, hard ceiling 30 s) and the cap exists only to keep the file
// small. Opus output always lands a few tens of milliseconds longer than the -t
// you ask for, so the target is set slightly under the cap and the real duration
// is measured afterwards.
//
// buildWaveform() is the 64 byte amplitude envelope the message carries on the
// audio. Display only, but real stickers have one.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { config } from './config.js';
import { ffmpegPath, ffprobePath } from './ffmpeg.js';

const run = promisify(execFile);

// WhatsApp's cap for the audio attachment is around 1 MB. Stay under it.
export const MAX_AUDIO_BYTES = 900000;
// 20 s by default. A working sound sticker from another bot carries 18 s, so the
// old 5 s cap was never the problem. Override with SOUND_STICKER_MAX_SECONDS.
export const HARD_MAX_SECONDS = 30;
// SOUND_STICKER_MAX_SECONDS من الإعدادات (الافتراضي 10، وهو اللي اشتغل).
export const DEFAULT_MAX_SECONDS = Math.min(config.soundStickerMaxSeconds, HARD_MAX_SECONDS);
const BITRATES = ['64k', '48k', '32k', '24k', '16k'];
// Progressively larger trims, in case a source still overshoots the cap.
const TRIM_MARGINS = [0.1, 0.4, 0.9];
const FADE_IN = 0.02;
const FADE_OUT = 0.06;

export class NoAudioTrackError extends Error {
  constructor() {
    super('source has no audio track');
    this.name = 'NoAudioTrackError';
  }
}

const writeIfBuffer = async (input, dir) => {
  if (typeof input === 'string') return input;
  if (!Buffer.isBuffer(input)) throw new TypeError('input must be a file path or a Buffer');
  const file = path.join(dir, 'source');
  await writeFile(file, input);
  return file;
};

const hasAudioStream = async (file, ffprobeBin) => {
  const { stdout } = await run(ffprobeBin, [
    '-v', 'error',
    '-select_streams', 'a',
    '-show_entries', 'stream=index',
    '-of', 'csv=p=0',
    file,
  ]);
  return stdout.trim().length > 0;
};

const probeSeconds = async (file, ffprobeBin) => {
  const { stdout } = await run(ffprobeBin, [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    file,
  ]);
  const seconds = Number.parseFloat(stdout.trim());
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
};

/**
 * The 64 byte amplitude envelope WhatsApp shows for audio: one byte per slice,
 * scaled so the loudest slice is 100.
 *
 * @param {Buffer|string} input Ogg/Opus bytes or a path
 * @returns {Promise<Buffer>} 64 bytes
 */
export async function buildWaveform(input, { ffmpegBin = ffmpegPath(), buckets = 64 } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sound-wave-'));
  try {
    const file = await writeIfBuffer(input, dir);
    const raw = path.join(dir, 'pcm.s16le');
    await run(ffmpegBin, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', file,
      '-vn', '-map', '0:a:0',
      '-ac', '1', '-ar', '8000',
      '-f', 's16le', raw,
    ]);

    const pcm = await readFile(raw);
    const samples = pcm.length >> 1;
    const out = Buffer.alloc(buckets);
    if (!samples) return out;

    const per = Math.max(1, Math.floor(samples / buckets));
    const amps = new Array(buckets).fill(0);
    let peak = 0;
    for (let bucket = 0; bucket < buckets; bucket += 1) {
      const start = bucket * per;
      const end = bucket === buckets - 1 ? samples : Math.min(samples, start + per);
      let sum = 0;
      for (let i = start; i < end; i += 1) {
        const sample = pcm.readInt16LE(i * 2) / 32768;
        sum += sample * sample;
      }
      const rms = Math.sqrt(sum / Math.max(1, end - start));
      amps[bucket] = rms;
      if (rms > peak) peak = rms;
    }

    for (let bucket = 0; bucket < buckets; bucket += 1) {
      out[bucket] = peak > 0 ? Math.max(0, Math.min(100, Math.round((amps[bucket] / peak) * 100))) : 0;
    }
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * @param {Buffer|string} input video or audio file, bytes or a path
 * @returns {Promise<{buffer: Buffer, mimetype: string, seconds: number, duration: number, bytes: number, waveform: Buffer}>}
 */
export async function extractSoundTrack(input, {
  maxSeconds = DEFAULT_MAX_SECONDS,
  maxBytes = MAX_AUDIO_BYTES,
  ffmpegBin = ffmpegPath(),
  ffprobeBin = ffprobePath(),
} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sound-sticker-'));
  const out = path.join(dir, 'sound.ogg');

  try {
    const file = await writeIfBuffer(input, dir);
    if (!(await hasAudioStream(file, ffprobeBin))) throw new NoAudioTrackError();

    let lastBytes = 0;
    let lastDuration = 0;

    for (const margin of TRIM_MARGINS) {
      const target = Math.max(0.5, maxSeconds - margin);
      const fadeOutAt = Math.max(0, target - FADE_OUT);

      for (const bitrate of BITRATES) {
        await run(ffmpegBin, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-i', file,
          '-t', target.toFixed(2),
          '-vn', '-map', '0:a:0',
          '-af', `afade=t=in:st=0:d=${FADE_IN},afade=t=out:st=${fadeOutAt.toFixed(2)}:d=${FADE_OUT}`,
          '-ar', '48000', '-ac', '1',
          '-c:a', 'libopus', '-b:a', bitrate, '-vbr', 'on',
          '-f', 'ogg', out,
        ]);

        const buffer = await readFile(out);
        const duration = await probeSeconds(out, ffprobeBin);
        lastBytes = buffer.length;
        lastDuration = duration;

        if (buffer.length <= maxBytes && duration <= maxSeconds) {
          const waveform = await buildWaveform(buffer, { ffmpegBin }).catch(() => null);
          return {
            buffer,
            mimetype: 'audio/ogg; codecs=opus',
            seconds: Math.max(1, Math.min(Math.round(duration), Math.floor(maxSeconds))),
            duration,
            bytes: buffer.length,
            waveform,
          };
        }
      }
    }

    if (lastBytes > maxBytes) {
      throw new Error(`encoded sound is ${lastBytes} bytes, over the ${maxBytes} byte cap`);
    }
    throw new Error(`encoded sound runs ${lastDuration.toFixed(2)}s, over the ${maxSeconds}s cap`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
