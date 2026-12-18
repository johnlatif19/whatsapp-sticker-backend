// توكنات وأسرار: توكن الجلسة لكل رقم، وهاش باسورد الأدمن.

import crypto from 'node:crypto';

export const newToken = () => crypto.randomBytes(32).toString('base64url');

export const newClaimId = () => crypto.randomBytes(24).toString('base64url');

export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** scrypt من node:crypto، من غير أي مكتبة زيادة. الصيغة: scrypt$salt$key */
export function hashPassword(password, salt = crypto.randomBytes(16)) {
  const key = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, saltHex, keyHex] = String(stored ?? '').split('$');
    if (scheme !== 'scrypt' || !saltHex || !keyHex) return false;
    const expected = Buffer.from(keyHex, 'hex');
    if (expected.length === 0) return false;
    const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}
