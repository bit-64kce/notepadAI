// Admin logic + /admin routes.

import { ADMIN_ENABLED, ADMIN_PW, PREVIEW_LEN } from './config';
import { db, loadByKey, now, qAll, qDelete, qSetPw } from './db';
import { err, HttpError, json, rateLimit, serveHtml } from './http';
import { ADMIN_COOKIE, cookieString, encodeSession, getAdminSession, type AdminSession } from './session';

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

export async function adminRoutes(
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

  if (path === '/admin' && method === 'GET') {
    return serveHtml('admin.html');
  }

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
