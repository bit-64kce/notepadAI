// Env config + startup guards. Importing this module validates the environment
// and exits the process if the session signing key is missing/weak.
//
// Env:
//   SESSION_SIGN_KEY   required, hex string >= 32 chars, must not equal the
//                      known leaked default from the Kotlin repo history.
//   NOTEPAD_ADMIN_PW   optional. Unset/blank → /admin disabled.
//   DB_PATH            default ./note.db
//   PORT               default 8080
//   NODE_ENV=production or NOTEPAD_ENV=prod  → Secure cookies
//   APP_VERSION        exposed to /health; not otherwise used

const LEAKED_SIGN_KEY = '6819b57a326945c1968f45236589';
const MIN_SIGN_KEY_HEX = 32;

export const SESSION_SIGN_KEY = (process.env['SESSION_SIGN_KEY'] ?? '').trim();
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

export const ADMIN_PW = (process.env['NOTEPAD_ADMIN_PW'] ?? '').trim() || null;
export const ADMIN_ENABLED = ADMIN_PW !== null;
export const DB_PATH = process.env['DB_PATH'] ?? './note.db';
export const PORT = Number(process.env['PORT'] ?? 8080);
export const IS_PROD =
  process.env['NODE_ENV'] === 'production' ||
  process.env['NOTEPAD_ENV'] === 'prod';
export const APP_VERSION = process.env['APP_VERSION'] ?? 'dev';

export const KEY_LENGTH = 7;
export const SHARE_LENGTH = 12;
export const MAX_CONTENT_BYTES = 20 * 1024 * 1024; // 20 MB
export const ADMIN_MAX_AGE_MS = 8 * 60 * 60 * 1000;
export const PREVIEW_LEN = 200;
export const KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
