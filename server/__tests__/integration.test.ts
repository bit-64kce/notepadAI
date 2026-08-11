// Integration tests. Spawn the server on a random port with an ephemeral DB
// and exercise routes end-to-end.
//
// Run: bun test

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type Subprocess } from 'bun';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let child: Subprocess<'ignore', 'pipe', 'pipe'>;
let baseUrl: string;
let tmp: string;

async function waitForHealth(url: string, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${url}/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`server never became healthy at ${url}`);
}

async function startServer(env: Record<string, string> = {}) {
  const port = 20000 + Math.floor(Math.random() * 10000);
  tmp = mkdtempSync(join(tmpdir(), 'notepad-lite-'));
  child = spawn({
    cmd: ['bun', 'server/index.ts'],
    env: {
      ...process.env,
      SESSION_SIGN_KEY: '0123456789abcdef0123456789abcdef',
      PORT: String(port),
      DB_PATH: join(tmp, 'note.db'),
      ...env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  baseUrl = `http://127.0.0.1:${port}`;
  await waitForHealth(baseUrl);
  return { baseUrl, child };
}

async function stopServer() {
  child?.kill();
  await child?.exited;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
}

async function jsonOf<T>(r: Response): Promise<T> { return await r.json() as T; }

interface DTO {
  id: number; noteKey: string; readOnlyUrl: string | null; content: string;
  lastUpdateTs: string; hasPassword: boolean; locked: boolean;
}
interface Summary { noteKey: string; password: string | null; readOnlyUrl: string | null; contentLength: number }
function makeClient() {
  const cookies: string[] = [];
  return async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookies.length) headers.set('cookie', cookies.join('; '));
    const r = await fetch(`${baseUrl}${path}`, { ...init, headers, redirect: 'manual' });
    const sc = r.headers.get('set-cookie');
    if (sc) {
      for (const c of sc.split(/,(?=[^ ]*=)/)) {
        const first = c.split(';')[0];
        if (first) cookies.push(first);
      }
    }
    return r;
  };
}

// ============================================================================
describe('config gating', () => {
  test('refuses to start without SESSION_SIGN_KEY', async () => {
    const port = 30000 + Math.floor(Math.random() * 5000);
    const t = mkdtempSync(join(tmpdir(), 'notepad-lite-noenv-'));
    const p = spawn({
      cmd: ['bun', 'server/index.ts'],
      env: { PATH: process.env['PATH']!, PORT: String(port), DB_PATH: join(t, 'x.db') },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const code = await p.exited;
    rmSync(t, { recursive: true, force: true });
    expect(code).not.toBe(0);
  });
});

// ============================================================================
describe('notes', () => {
  beforeAll(async () => { await startServer(); });
  afterAll(async () => { await stopServer(); });

  test('POST / creates a new note with random key', async () => {
    const c = makeClient();
    const r = await c('/', { method: 'POST' });
    expect(r.ok).toBe(true);
    const dto = await jsonOf<DTO>(r);
    expect(dto.noteKey).toMatch(/^[a-z0-9]{7}$/);
    expect(dto.content).toBe('');
    expect(dto.locked).toBe(false);
    expect(dto.hasPassword).toBe(false);
  });

  test('POST /keyname returns same synthetic note twice (no persistence)', async () => {
    const c = makeClient();
    const r1 = await c('/samekey', { method: 'POST' });
    const r2 = await c('/samekey', { method: 'POST' });
    const a = await jsonOf<DTO>(r1); const b = await jsonOf<DTO>(r2);
    expect(a.noteKey).toBe('samekey');
    expect(b.noteKey).toBe('samekey');
    // Neither call persisted the row.
    expect(a.id).toBe(0);
    expect(b.id).toBe(0);
  });

  test('invalid key returns 400', async () => {
    const c = makeClient();
    const r = await c('/bad%20key', { method: 'POST' });
    expect(r.status).toBe(400);
  });

  test('set-password without session returns 401', async () => {
    const c = makeClient();
    const r = await c('/set-password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'x' }),
    });
    expect(r.status).toBe(401);
  });

  test('set-password + unlock round-trip', async () => {
    const c = makeClient();
    await c('/pwtest', { method: 'POST' });
    // seed content so the row exists after set-password (setPassword also auto-creates)
    const r1 = await c('/set-password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'secret' }),
    });
    expect(r1.ok).toBe(true);

    const c2 = makeClient(); // fresh client → no session
    const r2 = await c2('/pwtest', { method: 'POST' });
    const dto = await jsonOf<DTO>(r2);
    expect(dto.locked).toBe(true);
    expect(dto.content).toBe('');
    expect(dto.hasPassword).toBe(true);

    const bad = await c2('/pwtest/unlock', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    // Rate limit is per IP; try may hit 429 depending on ordering — retry once.
    let status = bad.status;
    if (status === 429) {
      await new Promise((r) => setTimeout(r, 3200));
      const retry = await c2('/pwtest/unlock', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      status = retry.status;
    }
    expect(status).toBe(401);
  });

  test('rename to already-taken key returns 409', async () => {
    const c = makeClient();
    // Persist "takendst" via setPassword (auto-creates)
    await c('/takendst', { method: 'POST' });
    await c('/set-password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'x' }),
    });
    // New session on "origsrc" and try renaming to "takendst"
    const c2 = makeClient();
    await c2('/origsrc', { method: 'POST' });
    const r = await c2('/set-noteKey', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'takendst' }),
    });
    expect(r.status).toBe(409);
  });

  test('share URL round-trip', async () => {
    const c = makeClient();
    await c('/sharenote', { method: 'POST' });
    const r = await c('/generate-share', { method: 'POST' });
    const { readOnlyUrl } = await jsonOf<{ readOnlyUrl: string }>(r);
    expect(typeof readOnlyUrl).toBe('string');
    expect(readOnlyUrl.length).toBe(12);
    const c2 = makeClient();
    const r2 = await c2(`/share/${readOnlyUrl}`, { method: 'POST' });
    const dto = await jsonOf<DTO>(r2);
    expect(dto.noteKey).toBe('sharenote');
  });
});

// ============================================================================
describe('admin disabled by default', () => {
  beforeAll(async () => { await startServer(); });
  afterAll(async () => { await stopServer(); });

  test('/admin/status reports disabled', async () => {
    const r = await fetch(`${baseUrl}/admin/status`);
    const j = await jsonOf<{ enabled: boolean; loggedIn: boolean }>(r);
    expect(j.enabled).toBe(false);
  });

  test('/admin/login returns 503 when disabled', async () => {
    const r = await fetch(`${baseUrl}/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'x' }),
    });
    expect(r.status).toBe(503);
  });
});

// ============================================================================
describe('admin enabled', () => {
  beforeAll(async () => { await startServer({ NOTEPAD_ADMIN_PW: 'adminpw' }); });
  afterAll(async () => { await stopServer(); });

  test('login → list → delete → content → set-pw round-trip', async () => {
    const c = makeClient();
    // seed a couple notes
    await c('/n1', { method: 'POST' });
    await c('/set-password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'seed' }),
    });
    // wait 3s so auth rate limit refills before admin login
    await new Promise((r) => setTimeout(r, 3200));

    const c2 = makeClient();
    const login = await c2('/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'adminpw' }),
    });
    expect(login.ok).toBe(true);

    const list = await c2('/admin/notes');
    expect(list.ok).toBe(true);
    const rows = await jsonOf<Summary[]>(list);
    expect(rows.length).toBeGreaterThan(0);
    const n1 = rows.find((r) => r.noteKey === 'n1');
    expect(n1).toBeTruthy();
    expect(n1!.password).toBe('seed');

    // content
    const cr = await c2('/admin/notes/n1/content');
    const c1 = await jsonOf<{ noteKey: string; content: string }>(cr);
    expect(c1.noteKey).toBe('n1');

    // clear pw
    const setr = await c2('/admin/notes/n1/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: '' }),
    });
    expect(setr.ok).toBe(true);

    // delete
    const dr = await c2('/admin/notes/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keys: ['n1'] }),
    });
    const dj = await jsonOf<{ deleted: number }>(dr);
    expect(dj.deleted).toBe(1);
  }, 30_000);

  test('list requires login', async () => {
    const r = await fetch(`${baseUrl}/admin/notes`);
    expect(r.status).toBe(401);
  });
});
