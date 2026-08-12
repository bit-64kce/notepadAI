// Note business logic.

import {
  ensureNote, loadByKey, newUniqueNoteKey, newUniqueShareUrl, now,
  qCountKey, qDelete, qRename, qSetPw, qSetShare, qUpdateContent,
  toDTO, type NoteDTO,
} from './db';
import { HttpError } from './http';

export interface SetPasswordReq { password: string; currentPassword?: string | null }

export function loadNoteResponse(keyOrNull: string | null): NoteDTO {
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

export function unlockNote(key: string, password: string): NoteDTO {
  const row = loadByKey(key);
  if (!row) throw new HttpError(404, `The note with key '${key}' doesn't exist.`);
  if (row.password !== password) throw new HttpError(401, `Invalid password for note '${key}'.`);
  return toDTO(row);
}

export function updateContent(key: string, content: string) {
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

export function setPassword(key: string, req: SetPasswordReq) {
  const row = loadByKey(key) ?? ensureNote(key);
  if (row.password !== null && row.password !== (req.currentPassword ?? null)) {
    throw new HttpError(401, `Invalid password for note '${key}'.`);
  }
  const newPw = req.password.length === 0 ? null : req.password;
  qSetPw.run(newPw, now(), key);
}

export function renameNoteKey(oldKey: string, newKey: string) {
  if ((qCountKey.get(newKey)?.n ?? 0) !== 0) {
    throw new HttpError(409, `The note with key '${newKey}' already exists.`);
  }
  if (!loadByKey(oldKey)) ensureNote(oldKey);
  qRename.run(newKey, now(), oldKey);
}

export function generateShare(key: string): string {
  const row = loadByKey(key) ?? ensureNote(key);
  if (row.read_only_url) return row.read_only_url;
  const u = newUniqueShareUrl();
  qSetShare.run(u, key);
  return u;
}
