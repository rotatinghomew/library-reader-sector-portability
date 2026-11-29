import {randomBytes, timingSafeEqual} from 'node:crypto';

export function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

export function fromB64url(input) {
  return Buffer.from(input, 'base64url');
}

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

export function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
