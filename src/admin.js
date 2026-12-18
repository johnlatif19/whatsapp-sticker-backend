// توكنات الأدمن في الذاكرة: أول restart في Railway معناها تسجيل دخول تاني.

import { newToken } from './tokens.js';

const TTL_MS = 12 * 60 * 60 * 1000;
const tokens = new Map();

export function issueAdminToken() {
  const token = newToken();
  tokens.set(token, Date.now() + TTL_MS);
  return { token, expiresAt: Date.now() + TTL_MS };
}

export function checkAdminToken(token) {
  const expiry = tokens.get(String(token ?? ''));
  if (!expiry) return false;
  if (Date.now() > expiry) {
    tokens.delete(token);
    return false;
  }
  return true;
}

export function revokeAdminToken(token) {
  tokens.delete(String(token ?? ''));
}
