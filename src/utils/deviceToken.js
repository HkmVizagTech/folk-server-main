'use strict';

/**
 * The "remember this phone" token a FOLK member gets after their first check-in. It is `<payload>.<signature>`
 * (payload = base64url JSON { u: userId, iat }, signature = HMAC-SHA256), so the server can trust it without a
 * lookup table. It only ever *identifies* a member for a later one-tap check-in; it grants nothing else.
 */
const crypto = require('crypto');
const { hmacSha256Hex, safeEqualStrings } = require('./crypto');

const TTL_MS = 180 * 24 * 60 * 60 * 1000;

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url').toString('utf8');

/** `secret` must be a non-empty string; see config/env.js (ATTENDANCE_TOKEN_SECRET). */
const sign = (secret, userId, now = Date.now()) => {
  const payload = b64(JSON.stringify({ u: userId, iat: now }));
  return `${payload}.${hmacSha256Hex(secret, payload)}`;
};

/** The user id inside a valid, unexpired token, else null. Never throws. */
const verify = (secret, token, now = Date.now()) => {
  if (typeof token !== 'string' || token.length > 600) return null;
  const dot = token.indexOf('.');
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  if (!safeEqualStrings(hmacSha256Hex(secret, payload), token.slice(dot + 1))) return null;
  try {
    const { u, iat } = JSON.parse(unb64(payload));
    if (typeof u !== 'string' || !u || !Number.isFinite(iat) || now - iat > TTL_MS || iat > now + 60 * 1000) return null;
    return u;
  } catch { return null; }
};

// ---- OTP proof: "this phone number was verified a moment ago", good for one check-in session.
const PROOF_TTL_MS = 15 * 60 * 1000;

/** Signed proof that `phone` passed WhatsApp OTP verification. Distinct payload shape from a device token. */
const signProof = (secret, phone, now = Date.now()) => {
  const payload = b64(JSON.stringify({ k: 'otp', p: phone, exp: now + PROOF_TTL_MS }));
  return `${payload}.${hmacSha256Hex(secret, payload)}`;
};

/** True only for an unexpired proof issued for exactly this phone. Never throws. */
const verifyProof = (secret, token, phone, now = Date.now()) => {
  if (typeof token !== 'string' || token.length > 600) return false;
  const dot = token.indexOf('.');
  if (dot < 1) return false;
  const payload = token.slice(0, dot);
  if (!safeEqualStrings(hmacSha256Hex(secret, payload), token.slice(dot + 1))) return false;
  try {
    const { k, p, exp } = JSON.parse(unb64(payload));
    return k === 'otp' && p === phone && Number.isFinite(exp) && exp > now;
  } catch { return false; }
};

const randomSecret = () => crypto.randomBytes(32).toString('hex');

module.exports = { sign, verify, signProof, verifyProof, randomSecret, TTL_MS, PROOF_TTL_MS };
