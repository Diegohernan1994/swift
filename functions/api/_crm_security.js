/**
 * OWASP-grade Web Crypto security primitives for Cloudflare Pages Functions (Workers runtime).
 * Note: Cloudflare Workers SubtleCrypto PBKDF2 supports up to 100,000 iterations natively per call.
 */

export const PBKDF2_ITERATIONS = 100_000;
export const MIN_PASSWORD_LENGTH = 12;
export const WEBHOOK_MAX_SKEW_SECONDS = 300;
export const SESSION_COOKIE_NAME = 'swift_crm_session';

const encoder = new TextEncoder();

export function randomHex(bytes = 24) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateToken(bytes = 32) {
  return randomHex(bytes);
}

export function generateWebhookSecret() {
  return `whsec_${randomHex(24)}`;
}

export function timingSafeEqual(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (strA.length !== strB.length) return false;
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  const saltHex = Array.from(salt, (b) => b.toString(16).padStart(2, '0')).join('');
  const dkHex = Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('');
  return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${saltHex}$${dkHex}`;
}

export async function verifyPassword(password, storedHash) {
  try {
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
    const iterations = Number(parts[1]);
    if (!Number.isFinite(iterations) || iterations < 50_000 || iterations > 100_000) return false;
    const saltPairs = parts[2].match(/.{1,2}/g);
    if (!saltPairs) return false;
    const salt = new Uint8Array(saltPairs.map((h) => parseInt(h, 16)));
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      encoder.encode(String(password || '')),
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      keyMaterial,
      256
    );
    const actualHex = Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('');
    return timingSafeEqual(actualHex, parts[3]);
  } catch {
    return false;
  }
}

export async function computeWebhookSignature(secret, timestamp, eventId, rawBody) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${eventId}.${rawBody}`));
  const hex = Array.from(new Uint8Array(sigBuf), (b) => b.toString(16).padStart(2, '0')).join('');
  return `sha256=${hex}`;
}

export async function verifyWebhookRequest(secret, tsHdr, evHdr, sigHdr, rawBody) {
  if (!secret) return { ok: false, reason: 'Webhook secret not configured.' };
  if (!tsHdr || !evHdr || !sigHdr) return { ok: false, reason: 'Missing required signature headers.' };
  if (evHdr.length > 128 || !/^[A-Za-z0-9._:\-]+$/.test(evHdr)) {
    return { ok: false, reason: 'Invalid event ID format.' };
  }
  const ts = Number(tsHdr);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'Invalid timestamp.' };
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > WEBHOOK_MAX_SKEW_SECONDS) {
    return { ok: false, reason: 'Webhook timestamp outside allowed +/- 300s window.' };
  }
  const expected = await computeWebhookSignature(secret, tsHdr, evHdr, rawBody);
  if (!timingSafeEqual(expected, sigHdr.trim())) {
    return { ok: false, reason: 'Invalid webhook signature.' };
  }
  return { ok: true, reason: 'ok' };
}

export function sanitizeText(value, maxLen = 2000) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function sanitizeEnum(value, allowed, fallback) {
  const v = String(value || '').trim().toLowerCase();
  return allowed.includes(v) ? v : fallback;
}

export function parseCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return '';
}

export function makeSessionCookie(request, token, maxAge = 86400) {
  const isHttps = request.url.startsWith('https://');
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

export function buildSecurityHeaders(request, extra = {}) {
  const isHttps = request.url.startsWith('https://');
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
    'Cache-Control': 'no-store',
    ...extra,
  };
  if (isHttps) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

export function jsonResponse(request, status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildSecurityHeaders(request, extraHeaders),
    },
  });
}
