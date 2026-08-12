// HMAC-SHA256 signed session cookies — same wire format as the Ktor
// SessionTransportTransformerMessageAuthentication the frontend was built against.

import { ADMIN_MAX_AGE_MS, IS_PROD, SESSION_SIGN_KEY } from './config';

const signerKey = new TextEncoder().encode(SESSION_SIGN_KEY);
const HMAC_KEY = await crypto.subtle.importKey(
  'raw',
  signerKey,
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign', 'verify'],
);

async function sign(payload: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', HMAC_KEY, new TextEncoder().encode(payload));
  return Buffer.from(new Uint8Array(sig)).toString('base64url');
}

async function verify(payload: string, sigB64: string): Promise<boolean> {
  try {
    const sig = Buffer.from(sigB64, 'base64url');
    return await crypto.subtle.verify('HMAC', HMAC_KEY, sig, new TextEncoder().encode(payload));
  } catch {
    return false;
  }
}

export async function encodeSession<T>(obj: T): Promise<string> {
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = await sign(b64);
  return `${b64}.${sig}`;
}

export async function decodeSession<T>(value: string | null): Promise<T | null> {
  if (!value) return null;
  const dot = value.indexOf('.');
  if (dot < 0) return null;
  const b64 = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!(await verify(b64, sig))) return null;
  try {
    return JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

// ---------- Cookies ----------
export const NOTE_COOKIE = 'note_key';
export const ADMIN_COOKIE = 'admin_session';

export interface UserSession { noteKey: string }
export interface AdminSession { since: number }

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

export function cookieString(name: string, value: string | null): string {
  const attrs = [`Path=/`, `HttpOnly`, `SameSite=Strict`];
  if (IS_PROD) attrs.push('Secure');
  if (value === null) return `${name}=; ${attrs.join('; ')}; Max-Age=0`;
  return `${name}=${encodeURIComponent(value)}; ${attrs.join('; ')}`;
}

export async function getUserSession(req: Request): Promise<UserSession | null> {
  const c = parseCookies(req.headers.get('cookie'));
  return decodeSession<UserSession>(c[NOTE_COOKIE] ?? null);
}

export async function getAdminSession(req: Request): Promise<AdminSession | null> {
  const c = parseCookies(req.headers.get('cookie'));
  const s = await decodeSession<AdminSession>(c[ADMIN_COOKIE] ?? null);
  if (!s) return null;
  const age = Date.now() - s.since;
  if (age < 0 || age > ADMIN_MAX_AGE_MS) return null;
  return s;
}
