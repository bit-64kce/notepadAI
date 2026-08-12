// HTTP request dispatch.

import { adminRoutes } from './admin';
import { APP_VERSION, KEY_RE } from './config';
import { loadByShare, toDTO } from './db';
import { err, json, rateLimit, serveHtml, serveStatic, type WsData } from './http';
import {
  generateShare, loadNoteResponse, renameNoteKey, setPassword, unlockNote,
  type SetPasswordReq,
} from './notes';
import { cookieString, encodeSession, getUserSession, NOTE_COOKIE, type UserSession } from './session';

export async function route(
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
  if (path === '/admin' || path.startsWith('/admin/')) {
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
    const asset = await serveStatic(path);
    if (asset) return asset;
    // SPA fallback → index.html (any unknown GET)
    return serveHtml('index.html');
  }

  return err(404, 'not found');
}
