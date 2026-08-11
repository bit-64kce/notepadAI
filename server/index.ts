// Notepad — single-file Bun server.
// Replaces the previous Ktor backend. Same routes, same wire format,
// same session cookie contract, so the existing Vite/TypeScript frontend
// works unchanged.
//
// Run: bun server/index.ts        (SESSION_SIGN_KEY env required)
// Env:
//   SESSION_SIGN_KEY   required, hex string >= 32 chars, must not equal the
//                      known leaked default from the Kotlin repo history.
//   NOTEPAD_ADMIN_PW   optional. Unset/blank → /admin disabled.
//   DB_PATH            default ./note.db
//   PORT               default 8080
//   NODE_ENV=production or NOTEPAD_ENV=prod  → Secure cookies
//   APP_VERSION        exposed to /health; not otherwise used

import { Database } from 'bun:sqlite';

// ---------- Config ----------
const LEAKED_SIGN_KEY = '6819b57a326945c1968f45236589';
const MIN_SIGN_KEY_HEX = 32;

const SESSION_SIGN_KEY = (process.env['SESSION_SIGN_KEY'] ?? '').trim();
if (!SESSION_SIGN_KEY) {
  console.error('SESSION_SIGN_KEY is not set. Generate: openssl rand -hex 32');
  process.exit(1);
}
if (SESSION_SIGN_KEY === LEAKED_SIGN_KEY) {
  console.error('SESSION_SIGN_KEY matches the known-leaked default. Rotate it.');
  process.exit(1);
}
if (SESSION_SIGN_KEY.length < MIN_SIGN_KEY_HEX) {
  console.error(`SESSION_SIGN_KEY too short (${SESSION_SIGN_KEY.length}); need >= ${MIN_SIGN_KEY_HEX} hex chars.`);
  process.exit(1);
}

const ADMIN_PW = (process.env['NOTEPAD_ADMIN_PW'] ?? '').trim() || null;
const ADMIN_ENABLED = ADMIN_PW !== null;
const DB_PATH = process.env['DB_PATH'] ?? './note.db';
const PORT = Number(process.env['PORT'] ?? 8080);
const IS_PROD =
  process.env['NODE_ENV'] === 'production' ||
  process.env['NOTEPAD_ENV'] === 'prod';
const APP_VERSION = process.env['APP_VERSION'] ?? 'dev';

const KEY_LENGTH = 7;
const SHARE_LENGTH = 12;
const MAX_CONTENT_BYTES = 20 * 1024 * 1024; // 20 MB
const ADMIN_MAX_AGE_MS = 8 * 60 * 60 * 1000;
const PREVIEW_LEN = 200;
const KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;

// ---------- DB ----------
const db = new Database(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS note (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note_key TEXT NOT NULL UNIQUE,
    read_only_url TEXT UNIQUE,
    content TEXT NOT NULL DEFAULT '',
    password TEXT,
    last_update_ts INTEGER NOT NULL
  );
`);

// ---------- Types ----------
interface NoteRow {
  id: number;
  note_key: string;
  read_only_url: string | null;
  content: string;
  password: string | null;
  last_update_ts: number;
}

interface NoteDTO {
  id: number;
  noteKey: string;
  readOnlyUrl: string | null;
  content: string;
  lastUpdateTs: string;
  hasPassword: boolean;
  locked: boolean;
}

function toDTO(row: NoteRow, hideContent = false): NoteDTO {
  return {
    id: row.id,
    noteKey: row.note_key,
    readOnlyUrl: row.read_only_url,
    content: hideContent ? '' : row.content,
    lastUpdateTs: new Date(row.last_update_ts * 1000).toISOString(),
    hasPassword: row.password !== null,
    locked: hideContent,
  };
}

// ---------- Repo (prepared once) ----------
const qByKey = db.query<NoteRow, [string]>('SELECT * FROM note WHERE note_key = ?');
const qByShare = db.query<NoteRow, [string]>('SELECT * FROM note WHERE read_only_url = ?');
const qCountKey = db.query<{ n: number }, [string]>('SELECT count(*) as n FROM note WHERE note_key = ?');
const qCountShare = db.query<{ n: number }, [string]>('SELECT count(*) as n FROM note WHERE read_only_url = ?');
const qInsert = db.query<{ id: number }, [string, number]>(
  "INSERT INTO note (note_key, content, password, last_update_ts) VALUES (?, '', NULL, ?) RETURNING id",
);
const qUpdateContent = db.query<never, [string, number, string]>(
  'UPDATE note SET content = ?, last_update_ts = ? WHERE note_key = ?',
);
const qSetPw = db.query<never, [string | null, number, string]>(
  'UPDATE note SET password = ?, last_update_ts = ? WHERE note_key = ?',
);
const qSetShare = db.query<never, [string, string]>(
  'UPDATE note SET read_only_url = ? WHERE note_key = ?',
);
const qRename = db.query<never, [string, number, string]>(
  'UPDATE note SET note_key = ?, last_update_ts = ? WHERE note_key = ?',
);
const qDelete = db.query<never, [string]>('DELETE FROM note WHERE note_key = ?');
const qAll = db.query<NoteRow, []>('SELECT * FROM note ORDER BY last_update_ts DESC');

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function loadByKey(key: string): NoteRow | null {
  return qByKey.get(key) ?? null;
}

function loadByShare(url: string): NoteRow | null {
  return qByShare.get(url) ?? null;
}

function ensureNote(key: string): NoteRow {
  const existing = loadByKey(key);
  if (existing) return existing;
  qInsert.run(key, now());
  return loadByKey(key)!;
}

// ---------- Key generation ----------
const CHAR_POOL = 'abcdefghijklmnopqrstuvwxyz0123456789';
function randKey(n: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(n));
  let out = '';
  for (let i = 0; i < n; i++) out += CHAR_POOL[buf[i]! % CHAR_POOL.length];
  return out;
}
function newUniqueNoteKey(): string {
  while (true) {
    const k = randKey(KEY_LENGTH);
    if ((qCountKey.get(k)?.n ?? 0) === 0) return k;
  }
}
function newUniqueShareUrl(): string {
  while (true) {
    const u = randKey(SHARE_LENGTH);
    if ((qCountShare.get(u)?.n ?? 0) === 0) return u;
  }
}

// ---------- Cookie signing (HMAC-SHA256) ----------
const signerKey = new TextEncoder().encode(SESSION_SIGN_KEY);
async function importSignerKey() {
  return crypto.subtle.importKey(
    'raw',
    signerKey,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}
const HMAC_KEY = await importSignerKey();

async function sign(payload: string): Promise<string> {
  const sig = await crypto.subtle.sign('HMAC', HMAC_KEY, new TextEncoder().encode(payload));
  return Buffer.from(new Uint8Array(sig)).toString('base64url');
}
async function verify(payload: string, sigB64: string): Promise<boolean> {
  try {
    const sig = Buffer.from(sigB64, 'base64url');
    return await crypto.subtle.verify(
      'HMAC',
      HMAC_KEY,
      sig,
      new TextEncoder().encode(payload),
    );
  } catch {
    return false;
  }
}

async function encodeSession<T>(obj: T): Promise<string> {
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = await sign(b64);
  return `${b64}.${sig}`;
}
async function decodeSession<T>(value: string | null): Promise<T | null> {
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
const NOTE_COOKIE = 'note_key';
const ADMIN_COOKIE = 'admin_session';

interface UserSession { noteKey: string }
interface AdminSession { since: number }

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

function cookieString(name: string, value: string | null): string {
  const attrs = [`Path=/`, `HttpOnly`, `SameSite=Strict`];
  if (IS_PROD) attrs.push('Secure');
  if (value === null) {
    return `${name}=; ${attrs.join('; ')}; Max-Age=0`;
  }
  return `${name}=${encodeURIComponent(value)}; ${attrs.join('; ')}`;
}

async function getUserSession(req: Request): Promise<UserSession | null> {
  const c = parseCookies(req.headers.get('cookie'));
  return decodeSession<UserSession>(c[NOTE_COOKIE] ?? null);
}
async function getAdminSession(req: Request): Promise<AdminSession | null> {
  const c = parseCookies(req.headers.get('cookie'));
  const s = await decodeSession<AdminSession>(c[ADMIN_COOKIE] ?? null);
  if (!s) return null;
  const age = Date.now() - s.since;
  if (age < 0 || age > ADMIN_MAX_AGE_MS) return null;
  return s;
}

// ---------- Rate limit (per-IP token bucket) ----------
interface Bucket { tokens: number; last: number }
const buckets: Map<string, Bucket> = new Map();

function rateLimit(ip: string, name: 'auth' | 'write'): boolean {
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

// ---------- HTTP helpers ----------
function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}
function err(status: number, msg: string): Response { return json({ error: msg }, { status }); }
function clientIp(req: Request, srv: Bun.Server<WsData>): string {
  const fwd = req.headers.get('x-forwarded-for');
  if (fwd) return fwd.split(',')[0]!.trim();
  return srv.requestIP(req)?.address ?? 'unknown';
}

// ---------- Business logic ----------
function loadNoteResponse(keyOrNull: string | null): NoteDTO {
  const key = keyOrNull ?? newUniqueNoteKey();
  const row = loadByKey(key);
  if (row) return toDTO(row, row.password !== null);
  // synthetic — no row created until first non-empty write / pw / share / rename
  return {
    id: 0,
    noteKey: key,
    readOnlyUrl: null,
    content: '',
    lastUpdateTs: new Date().toISOString(),
    hasPassword: false,
    locked: false,
  };
}

function unlockNote(key: string, password: string): NoteDTO {
  const row = loadByKey(key);
  if (!row) throw new HttpError(404, `The note with key '${key}' doesn't exist.`);
  if (row.password !== password) throw new HttpError(401, `Invalid password for note '${key}'.`);
  return toDTO(row);
}

function updateContent(key: string, content: string) {
  const row = loadByKey(key);
  if (content.length === 0) {
    if (row && row.password === null && row.read_only_url === null) {
      qDelete.run(key);
    } else if (row) {
      qUpdateContent.run(content, now(), key);
    }
    return;
  }
  if (!row) ensureNote(key);
  qUpdateContent.run(content, now(), key);
}

interface SetPasswordReq { password: string; currentPassword?: string | null }
function setPassword(key: string, req: SetPasswordReq) {
  const row = loadByKey(key) ?? ensureNote(key);
  if (row.password !== null && row.password !== (req.currentPassword ?? null)) {
    throw new HttpError(401, `Invalid password for note '${key}'.`);
  }
  const newPw = req.password.length === 0 ? null : req.password;
  qSetPw.run(newPw, now(), key);
}

function renameNoteKey(oldKey: string, newKey: string) {
  if ((qCountKey.get(newKey)?.n ?? 0) !== 0) {
    throw new HttpError(409, `The note with key '${newKey}' already exists.`);
  }
  if (!loadByKey(oldKey)) ensureNote(oldKey);
  qRename.run(newKey, now(), oldKey);
}

function generateShare(key: string): string {
  const row = loadByKey(key) ?? ensureNote(key);
  if (row.read_only_url) return row.read_only_url;
  const u = newUniqueShareUrl();
  qSetShare.run(u, key);
  return u;
}

// ---------- Admin ----------
interface NoteSummary {
  id: number;
  noteKey: string;
  preview: string;
  contentLength: number;
  password: string | null;
  readOnlyUrl: string | null;
  lastUpdateTs: string;
}

function adminList(): NoteSummary[] {
  return qAll.all().map((r) => ({
    id: r.id,
    noteKey: r.note_key,
    preview: r.content.slice(0, PREVIEW_LEN),
    contentLength: r.content.length,
    password: r.password,
    readOnlyUrl: r.read_only_url,
    lastUpdateTs: new Date(r.last_update_ts * 1000).toISOString(),
  }));
}

function adminDelete(keys: string[]): number {
  if (keys.length === 0) return 0;
  let n = 0;
  db.transaction(() => {
    for (const k of keys) {
      const res = qDelete.run(k);
      n += res.changes;
    }
  })();
  return n;
}

function adminGetContent(key: string): string {
  const row = loadByKey(key);
  if (!row) throw new HttpError(404, `The note with key '${key}' doesn't exist.`);
  return row.content;
}

function adminSetPassword(key: string, password: string) {
  const row = loadByKey(key);
  if (!row) throw new HttpError(404, `The note with key '${key}' doesn't exist.`);
  const newPw = password.trim().length === 0 ? null : password;
  qSetPw.run(newPw, now(), key);
}

// ---------- Static assets ----------
const STATIC_ROOT = new URL('../frontend/dist/', import.meta.url).pathname;

async function serveStatic(pathname: string): Promise<Response | null> {
  const rel = pathname.replace(/^\/+/, '') || 'index.html';
  const path = `${STATIC_ROOT}${rel}`;
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  return new Response(f);
}
async function serveHtml(name: string): Promise<Response> {
  const f = Bun.file(`${STATIC_ROOT}${name}`);
  if (!(await f.exists())) return new Response(`missing ${name}`, { status: 500 });
  return new Response(f, { headers: { 'content-type': 'text/html; charset=UTF-8' } });
}

// ---------- Errors ----------
class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ---------- WebSocket bookkeeping ----------
interface WsData { noteKey: string; ip: string }

const server = Bun.serve<WsData>({
  port: PORT,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;
    const ip = clientIp(req, srv);
    try {
      return await route(req, path, method, ip, srv);
    } catch (e) {
      if (e instanceof HttpError) return err(e.status, e.message);
      console.error(e);
      return err(500, 'internal error');
    }
  },
  websocket: {
    maxPayloadLength: MAX_CONTENT_BYTES,
    open() { /* auth already checked in upgrade() */ },
    async message(ws, raw) {
      const key = ws.data.noteKey;
      const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
      if (text.length > MAX_CONTENT_BYTES) {
        ws.send('err:content too large');
        return;
      }
      if (!rateLimit(ws.data.ip, 'write')) {
        ws.send('err:rate limited');
        return;
      }
      try {
        updateContent(key, text);
        ws.send('ok');
      } catch (e) {
        ws.send(`err:${(e as Error).message}`);
      }
    },
    close() {},
  },
});

async function route(
  req: Request,
  path: string,
  method: string,
  ip: string,
  srv: Bun.Server<WsData>,
): Promise<Response> {
  // ---------- WebSocket upgrade ----------
  const wsMatch = path.match(/^\/ws\/([^/]+)$/);
  if (wsMatch) {
    const key = decodeURIComponent(wsMatch[1]!);
    const sess = await getUserSession(req);
    if (!sess || sess.noteKey !== key) {
      return new Response('unauthorized', { status: 401 });
    }
    const ok = srv.upgrade(req, { data: { noteKey: key, ip } });
    return ok
      ? new Response(null, { status: 101 })
      : new Response('upgrade failed', { status: 400 });
  }

  // ---------- Admin ----------
  if (path.startsWith('/admin')) {
    return await adminRoutes(req, path, method, ip);
  }

  // ---------- /health ----------
  if (path === '/health' && method === 'GET') {
    return json({ ok: true, version: APP_VERSION });
  }

  // ---------- Note routes ----------
  // POST /{noteKey?}       load/create
  // POST /{noteKey}/unlock  unlock
  // POST /share/{roUrl}    load by share url
  // PUT  /set-password    set/change
  // PUT  /set-noteKey     rename
  // POST /generate-share  share url
  // GET fallthrough → static / SPA

  if (method === 'PUT' && path === '/set-password') {
    if (!rateLimit(ip, 'write')) return err(429, 'rate limited');
    const sess = await getUserSession(req);
    if (!sess) return err(401, 'unauthorized');
    const body = await req.json() as SetPasswordReq;
    setPassword(sess.noteKey, body);
    return json({ 'set-password': 'ok' });
  }

  if (method === 'PUT' && path === '/set-noteKey') {
    if (!rateLimit(ip, 'write')) return err(429, 'rate limited');
    const sess = await getUserSession(req);
    if (!sess) return err(401, 'unauthorized');
    const { key } = await req.json() as { key: string };
    if (!KEY_RE.test(key)) return err(400, 'invalid key');
    renameNoteKey(sess.noteKey, key);
    const cookie = await encodeSession<UserSession>({ noteKey: key });
    return json({ 'set-noteKey': 'ok' }, {
      headers: { 'set-cookie': cookieString(NOTE_COOKIE, cookie) },
    });
  }

  if (method === 'POST' && path === '/generate-share') {
    if (!rateLimit(ip, 'write')) return err(429, 'rate limited');
    const sess = await getUserSession(req);
    if (!sess) return err(401, 'unauthorized');
    const url = generateShare(sess.noteKey);
    return json({ readOnlyUrl: url });
  }

  const shareMatch = path.match(/^\/share\/([^/]+)$/);
  if (shareMatch && method === 'POST') {
    const roUrl = decodeURIComponent(shareMatch[1]!);
    const row = loadByShare(roUrl);
    if (!row) return err(404, `The note with key '${roUrl}' doesn't exist.`);
    return json(toDTO(row));
  }

  const unlockMatch = path.match(/^\/([^/]+)\/unlock$/);
  if (unlockMatch && method === 'POST') {
    const key = decodeURIComponent(unlockMatch[1]!);
    if (!rateLimit(ip, 'auth')) return err(429, 'rate limited');
    const { password } = await req.json() as { password: string };
    const dto = unlockNote(key, password);
    const cookie = await encodeSession<UserSession>({ noteKey: dto.noteKey });
    return json(dto, { headers: { 'set-cookie': cookieString(NOTE_COOKIE, cookie) } });
  }

  const rootPost = path.match(/^\/([^/]*)$/);
  if (rootPost && method === 'POST') {
    let key: string | null = decodeURIComponent(rootPost[1]!);
    if (key === '') key = null;
    else if (!KEY_RE.test(key)) return err(400, 'invalid key');
    const dto = loadNoteResponse(key);
    const cookie = await encodeSession<UserSession>({ noteKey: dto.noteKey });
    return json(dto, { headers: { 'set-cookie': cookieString(NOTE_COOKIE, cookie) } });
  }

  // ---------- Static / SPA ----------
  if (method === 'GET') {
    if (path === '/admin') return serveHtml('admin.html');
    const asset = await serveStatic(path);
    if (asset) return asset;
    // SPA fallback → index.html (any unknown GET)
    return serveHtml('index.html');
  }

  return err(404, 'not found');
}

async function adminRoutes(
  req: Request,
  path: string,
  method: string,
  ip: string,
): Promise<Response> {
  const requireAdmin = async () => {
    const s = await getAdminSession(req);
    if (!s) throw new HttpError(401, 'Admin authentication required.');
    return s;
  };

  if (path === '/admin/status' && method === 'GET') {
    const s = await getAdminSession(req);
    return json({ enabled: ADMIN_ENABLED, loggedIn: s !== null });
  }

  if (path === '/admin/login' && method === 'POST') {
    if (!ADMIN_ENABLED) return err(503, 'Admin is disabled: set NOTEPAD_ADMIN_PW to enable.');
    if (!rateLimit(ip, 'auth')) return err(429, 'rate limited');
    const { password } = await req.json() as { password: string };
    if (password !== ADMIN_PW) return err(401, 'Admin authentication required.');
    const cookie = await encodeSession<AdminSession>({ since: Date.now() });
    return json({ ok: true }, { headers: { 'set-cookie': cookieString(ADMIN_COOKIE, cookie) } });
  }

  if (path === '/admin/logout' && method === 'POST') {
    return json({ ok: true }, { headers: { 'set-cookie': cookieString(ADMIN_COOKIE, null) } });
  }

  if (path === '/admin/notes' && method === 'GET') {
    await requireAdmin();
    return json(adminList());
  }

  if (path === '/admin/notes/delete' && method === 'POST') {
    await requireAdmin();
    const { keys } = await req.json() as { keys: string[] };
    return json({ deleted: adminDelete(keys) });
  }

  const contentMatch = path.match(/^\/admin\/notes\/([^/]+)\/content$/);
  if (contentMatch && method === 'GET') {
    await requireAdmin();
    const key = decodeURIComponent(contentMatch[1]!);
    return json({ noteKey: key, content: adminGetContent(key) });
  }

  const pwMatch = path.match(/^\/admin\/notes\/([^/]+)\/password$/);
  if (pwMatch && method === 'POST') {
    await requireAdmin();
    const key = decodeURIComponent(pwMatch[1]!);
    const { password } = await req.json() as { password: string };
    adminSetPassword(key, password);
    return json({ ok: true });
  }

  return err(404, 'not found');
}

console.log(`notepad-lite listening on http://localhost:${PORT}  db=${DB_PATH}  admin=${ADMIN_ENABLED ? 'on' : 'off'}  prod=${IS_PROD}`);
void server;
