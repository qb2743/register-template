import { Hono } from 'hono';
import { requireAdmin, type AdminEnv } from './admin.js';
import { getDb, getSetting, setSetting } from '../db.js';
import { fetchWithTimeout } from '../utils.js';
import { createLogger } from '../logger.js';
import { errorMessage } from '../errors.js';

export const gptmailRoutes = new Hono<AdminEnv>();
const log = createLogger('gptmail-route');

gptmailRoutes.use('/gptmail/*', requireAdmin);

gptmailRoutes.get('/gptmail/config', (c) => {
  return c.json({
    proxyUrl: getSetting('gptmail_proxy_url', 'http://127.0.0.1:8787'),
    proxyKey: getSetting('gptmail_proxy_key', '') ? '***' : '',
  });
});

gptmailRoutes.put('/gptmail/config', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (body.proxyUrl !== undefined) setSetting('gptmail_proxy_url', String(body.proxyUrl).replace(/\/+$/, ''));
  if (body.proxyKey !== undefined) setSetting('gptmail_proxy_key', String(body.proxyKey));
  return c.json({ ok: true });
});

gptmailRoutes.post('/gptmail/test', async (c) => {
  const proxyUrl = getSetting('gptmail_proxy_url', 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const proxyKey = getSetting('gptmail_proxy_key', '');
  const headers: Record<string, string> = {};
  if (proxyKey) headers.Authorization = `Bearer ${proxyKey}`;

  try {
    const res = await fetchWithTimeout(`${proxyUrl}/healthz`, { headers, timeout: 10000 });
    const data = await res.json().catch(() => ({}));
    return c.json({ ok: res.ok, status: res.status, data });
  } catch (e) {
    log.warn('GPTMail connection test failed', { error: errorMessage(e) });
    return c.json({ ok: false, error: errorMessage(e) }, 502);
  }
});
