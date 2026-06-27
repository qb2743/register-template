import { Hono } from 'hono';
import { requireAdmin, type AdminEnv } from './admin.js';
import { getSetting, setSetting } from '../db.js';
import { fetchWithTimeout } from '../utils.js';
import { createLogger } from '../logger.js';
import { errorMessage } from '../errors.js';

export const cfmailRoutes = new Hono<AdminEnv>();
const log = createLogger('cfmail-route');

cfmailRoutes.use('/cfmail/*', requireAdmin);

cfmailRoutes.get('/cfmail/config', (c) => {
  return c.json({
    apiBase: getSetting('cfmail_api_base', 'https://temp-email-api.awsl.uk'),
    password: getSetting('cfmail_password', '') ? '***' : '',
  });
});

cfmailRoutes.put('/cfmail/config', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (body.apiBase !== undefined) setSetting('cfmail_api_base', String(body.apiBase).replace(/\/+$/, ''));
  if (body.password !== undefined) setSetting('cfmail_password', String(body.password));
  return c.json({ ok: true });
});

cfmailRoutes.post('/cfmail/test', async (c) => {
  const apiBase = (getSetting('cfmail_api_base', '') || process.env.CFMAIL_API_BASE || 'https://temp-email-api.awsl.uk').replace(/\/+$/, '');

  try {
    const res = await fetchWithTimeout(`${apiBase}/open_api/settings`, { timeout: 10000 });
    const data = await res.json().catch(() => ({})) as Record<string, unknown>;
    const domains = (data.domains as string[]) ?? [];
    return c.json({ ok: res.ok, status: res.status, domains: domains.slice(0, 10), domainCount: domains.length });
  } catch (e) {
    log.warn('Cloudflare Temp Email connection test failed', { error: errorMessage(e) });
    return c.json({ ok: false, error: errorMessage(e) }, 502);
  }
});
