// مسار ffmpeg و ffprobe. الترتيب: اللي متسطّب على النظام (nixpacks)، ولو مش
// موجود الباينري اللي بييجي مع الحزم الاختيارية (@ffmpeg-installer)، ولو ده
// كمان مش موجود بنرجع الاسم الافتراضي والسيرفر بيقول في /healthz إنه ناقص.

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const cache = new Map();

function works(bin) {
  if (!bin) return false;
  try {
    return spawnSync(bin, ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

function installerPath(packageName) {
  try {
    const mod = require(packageName);
    return typeof mod?.path === 'string' ? mod.path : null;
  } catch {
    return null;
  }
}

export function ffmpegPath() {
  if (cache.has('ffmpeg')) return cache.get('ffmpeg');
  let bin = works('ffmpeg') ? 'ffmpeg' : null;
  if (!bin) {
    const packaged = installerPath('@ffmpeg-installer/ffmpeg');
    if (works(packaged)) bin = packaged;
  }
  const resolved = bin ?? 'ffmpeg';
  cache.set('ffmpeg', resolved);
  return resolved;
}

export function ffprobePath() {
  if (cache.has('ffprobe')) return cache.get('ffprobe');
  let bin = works('ffprobe') ? 'ffprobe' : null;
  if (!bin) {
    const packaged = installerPath('@ffprobe-installer/ffprobe');
    if (works(packaged)) bin = packaged;
  }
  if (!bin) {
    // بعض النسخ بتحط ffprobe جنب ffmpeg في نفس المجلد.
    const ffmpeg = ffmpegPath();
    if (ffmpeg.includes(path.sep)) {
      const sibling = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
      if (works(sibling)) bin = sibling;
    }
  }
  const resolved = bin ?? 'ffprobe';
  cache.set('ffprobe', resolved);
  return resolved;
}

export const hasFfmpeg = () => works(ffmpegPath());
export const hasFfprobe = () => works(ffprobePath());
