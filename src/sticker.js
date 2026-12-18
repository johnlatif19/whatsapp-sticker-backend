import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { ffmpegPath } from './ffmpeg.js';

export class StickerError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'TIMEOUT' | 'FFMPEG' | 'TOO_BIG' | 'NO_FFMPEG'
  }
}

// Scale to fit inside 512x512 keeping aspect ratio, then pad with transparency.
const FIT = 'scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,' +
  'format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000';

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    // No shell: args are passed as an array, so file names cannot inject commands.
    const proc = spawn(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new StickerError('TIMEOUT', 'ffmpeg timed out'));
    }, config.ffmpegTimeoutMs);
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(new StickerError(err.code === 'ENOENT' ? 'NO_FFMPEG' : 'FFMPEG', err.message));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      code === 0 ? resolve() : reject(new StickerError('FFMPEG', `ffmpeg exited with ${code}`));
    });
  });
}

/**
 * Convert a video/gif buffer to an animated WebP sticker.
 * Tries decreasing quality until the file fits under maxStickerBytes.
 */
export async function videoToSticker(buffer) {
  const dir = await mkdtemp(path.join(tmpdir(), 'stk-'));
  try {
    const input = path.join(dir, 'in.bin');
    const output = path.join(dir, 'out.webp');
    await writeFile(input, buffer);

    const attempts = [
      { fps: 15, q: 60 },
      { fps: 12, q: 45 },
      { fps: 10, q: 30 },
      { fps: 8, q: 20 },
    ];
    for (const { fps, q } of attempts) {
      await runFfmpeg([
        '-t', String(config.maxStickerSeconds),
        '-i', input,
        '-an',
        '-vf', `fps=${fps},${FIT}`,
        '-c:v', 'libwebp',
        '-loop', '0',
        '-q:v', String(q),
        '-compression_level', '6',
        '-preset', 'default',
        output,
      ]);
      const out = await readFile(output);
      if (out.length <= config.maxStickerBytes) return out;
    }
    throw new StickerError('TOO_BIG', 'sticker still too large');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Convert an image buffer to a static WebP sticker. */
export async function imageToSticker(buffer) {
  const dir = await mkdtemp(path.join(tmpdir(), 'stk-'));
  try {
    const input = path.join(dir, 'in.bin');
    const output = path.join(dir, 'out.webp');
    await writeFile(input, buffer);
    await runFfmpeg([
      '-i', input,
      '-frames:v', '1',
      '-vf', FIT,
      '-c:v', 'libwebp',
      '-q:v', '80',
      output,
    ]);
    const out = await readFile(output);
    if (out.length > config.maxStickerBytes) throw new StickerError('TOO_BIG', 'sticker too large');
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
