// HTTP helpers: JSON responses, error type, per-IP rate limiting, static assets.

import { dirname } from 'path';

export interface WsData { noteKey: string; ip: string }

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

export function err(status: number, msg: string): Response {
  return json({ error: msg }, { status });
}

export function clientIp(req: Request, srv: Bun.Server<WsData>): string {
  const fwd = req.headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0]!.trim();
  return srv.requestIP(req)?.address ?? 'unknown';
}

// ---------- Rate limit (per-IP token bucket) ----------
interface Bucket { tokens: number; last: number }
const buckets: Map<string, Bucket> = new Map();

export function rateLimit(ip: string, name: 'auth' | 'write'): boolean {
  const cfg = name === 'auth'
    ? { limit: 1, refillMs: 3_000 }        // 1 req / 3 s
    : { limit: 120, refillMs: 60_000 };    // 120 req / min
  const now = Date.now();
  const k = `${name}:${ip}`;
  const b = buckets.get(k) ?? { tokens: cfg.limit, last: now };
  const refill = ((now - b.last) / cfg.refillMs) * cfg.limit;
  b.tokens = Math.min(cfg.limit, b.tokens + refill);
  b.last = now;
  if (b.tokens < 1) { buckets.set(k, b); return false; }
  b.tokens -= 1;
  buckets.set(k, b);
  return true;
}

setInterval(() => {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [k, b] of buckets) if (b.last < cutoff) buckets.delete(k);
}, 60_000).unref();

// ---------- Static assets ----------
// In a `bun build --compile` binary import.meta.dir is the virtual /$bunfs/root,
// so assets must be resolved next to the executable instead.
const STATIC_ROOT = process.env['STATIC_ROOT']?.replace(/\/?$/, '/')
  ?? (import.meta.dir.startsWith('/$bunfs')
    ? `${dirname(process.execPath)}/frontend/dist/`
    : new URL('../frontend/dist/', import.meta.url).pathname);

export async function serveStatic(pathname: string): Promise<Response | null> {
  const rel = pathname.replace(/^\/+/, '') || 'index.html';
  const f = Bun.file(`${STATIC_ROOT}${rel}`);
  if (!(await f.exists())) return null;
  return new Response(f);
}

export async function serveHtml(name: string): Promise<Response> {
  const f = Bun.file(`${STATIC_ROOT}${name}`);
  if (!(await f.exists())) return new Response(`missing ${name}`, { status: 500 });
  return new Response(f, { headers: { 'content-type': 'text/html; charset=UTF-8' } });
}
