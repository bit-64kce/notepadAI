// SQLite schema, prepared statements, row/DTO types and key generation.

import { Database } from 'bun:sqlite';
import { DB_PATH, KEY_LENGTH, SHARE_LENGTH } from './config';

export const db = new Database(DB_PATH);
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

export interface NoteRow {
  id: number;
  note_key: string;
  read_only_url: string | null;
  content: string;
  password: string | null;
  last_update_ts: number;
}

export interface NoteDTO {
  id: number;
  noteKey: string;
  readOnlyUrl: string | null;
  content: string;
  lastUpdateTs: string;
  hasPassword: boolean;
  locked: boolean;
}

export function toDTO(row: NoteRow, hideContent = false): NoteDTO {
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

// ---------- Prepared statements ----------
export const qByKey = db.query<NoteRow, [string]>('SELECT * FROM note WHERE note_key = ?');
export const qByShare = db.query<NoteRow, [string]>('SELECT * FROM note WHERE read_only_url = ?');
export const qCountKey = db.query<{ n: number }, [string]>('SELECT count(*) as n FROM note WHERE note_key = ?');
export const qCountShare = db.query<{ n: number }, [string]>('SELECT count(*) as n FROM note WHERE read_only_url = ?');
export const qInsert = db.query<{ id: number }, [string, number]>(
  "INSERT INTO note (note_key, content, password, last_update_ts) VALUES (?, '', NULL, ?) RETURNING id",
);
export const qUpdateContent = db.query<never, [string, number, string]>(
  'UPDATE note SET content = ?, last_update_ts = ? WHERE note_key = ?',
);
export const qSetPw = db.query<never, [string | null, number, string]>(
  'UPDATE note SET password = ?, last_update_ts = ? WHERE note_key = ?',
);
export const qSetShare = db.query<never, [string, string]>(
  'UPDATE note SET read_only_url = ? WHERE note_key = ?',
);
export const qRename = db.query<never, [string, number, string]>(
  'UPDATE note SET note_key = ?, last_update_ts = ? WHERE note_key = ?',
);
export const qDelete = db.query<never, [string]>('DELETE FROM note WHERE note_key = ?');
export const qAll = db.query<NoteRow, []>('SELECT * FROM note ORDER BY last_update_ts DESC');

export function now(): number {
  return Math.floor(Date.now() / 1000);
}

export function loadByKey(key: string): NoteRow | null {
  return qByKey.get(key) ?? null;
}

export function loadByShare(url: string): NoteRow | null {
  return qByShare.get(url) ?? null;
}

export function ensureNote(key: string): NoteRow {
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

export function newUniqueNoteKey(): string {
  while (true) {
    const k = randKey(KEY_LENGTH);
    if ((qCountKey.get(k)?.n ?? 0) === 0) return k;
  }
}

export function newUniqueShareUrl(): string {
  while (true) {
    const u = randKey(SHARE_LENGTH);
    if ((qCountShare.get(u)?.n ?? 0) === 0) return u;
  }
}
