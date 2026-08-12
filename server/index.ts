// Notepad — Bun server entry point.
// Replaces the previous Ktor backend. Same routes, same wire format,
// same session cookie contract, so the existing Vite/TypeScript frontend
// works unchanged.
//
// Run: bun server/index.ts        (SESSION_SIGN_KEY env required — see config.ts)

import { ADMIN_ENABLED, DB_PATH, IS_PROD, MAX_CONTENT_BYTES, PORT } from './config';
import { clientIp, err, HttpError, rateLimit, type WsData } from './http';
import { updateContent } from './notes';
import { route } from './routes';

const server = Bun.serve<WsData>({
  port: PORT,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const ip = clientIp(req, srv);
    try {
      return await route(req, url.pathname, req.method, ip, srv);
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

console.log(`notepad-lite listening on http://localhost:${PORT}  db=${DB_PATH}  admin=${ADMIN_ENABLED ? 'on' : 'off'}  prod=${IS_PROD}`);
void server;
