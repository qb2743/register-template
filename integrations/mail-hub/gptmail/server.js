import dns from 'node:dns';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { URL } from 'node:url';

dns.setDefaultResultOrder('ipv4first');

const REFRESH_BUFFER_SECONDS = 120;

const CONFIG = {
  port: intEnv('PORT', 8787),
  host: env('HOST', '0.0.0.0'),
  upstreamOrigin: trimTrailingSlash(env('GPTMAIL_UPSTREAM', 'https://mail.chatgpt.org.uk')),
  browserPath: normalizePath(env('GPTMAIL_BROWSER_PATH', '/zh/')),
  exposeProxyKey: env('GPTMAIL_PROXY_KEY', ''),
  corsOrigin: env('CORS_ORIGIN', '*'),
  requestTimeoutMs: intEnv('REQUEST_TIMEOUT_MS', 30000),
  rateLimitPerMinute: intEnv('RATE_LIMIT_PER_MINUTE', 120),
};

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const API_ROUTES = [
  { method: 'GET', pattern: /^\/api\/generate-email$/ },
  { method: 'POST', pattern: /^\/api\/generate-email$/ },
  { method: 'GET', pattern: /^\/api\/emails$/ },
  { method: 'GET', pattern: /^\/api\/email\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/api\/email\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/api\/emails\/clear$/ },
  { method: 'GET', pattern: /^\/api\/stats$/ },
  { method: 'GET', pattern: /^\/api\/statistics\/24h$/ },
  { method: 'GET', pattern: /^\/api\/statistics\/top-subjects$/ },
  { method: 'GET', pattern: /^\/api\/statistics\/top-domains$/ },
  { method: 'GET', pattern: /^\/api\/statistics\/top-senders$/ },
  { method: 'GET', pattern: /^\/api\/public-key-status$/ },
];

const browserSession = {
  auth: { token: '', email: '', expiresAt: 0 },
  bootstrapPromise: null,
  refreshPromises: new Map(),
};

const cookieJar = new Map();
const messageEmailCache = new Map();
const rateBuckets = new Map();
const logFile = process.env.LOG_FILE || path.join(process.cwd(), 'runtime', 'gptmail.log');

setupFileLogging(logFile);

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now();
  res.on('finish', () => logAccess(req, res, startedAt));

  try {
    const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'OPTIONS') {
      sendCors(res);
      res.writeHead(204);
      res.end();
      return;
    }

    if (requestUrl.pathname === '/healthz') {
      await handleHealth(req, res);
      return;
    }

    if (requestUrl.pathname === '/api-docs') {
      sendJson(res, 200, apiDocsPayload(req));
      return;
    }

    if (requestUrl.pathname.startsWith('/api/')) {
      await handleApiProxy(req, res, requestUrl);
      return;
    }

    await handleWebProxy(req, res, requestUrl);
  } catch (error) {
    console.error(`[${new Date().toISOString()}] request error`, {
      method: req.method,
      url: req.url,
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });

    if (res.headersSent) {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    sendJson(res, 500, {
      success: false,
      error: 'proxy_internal_error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

server.listen(CONFIG.port, CONFIG.host, () => {
  console.log(`GPTMail proxy listening on http://${CONFIG.host}:${CONFIG.port}`);
  console.log(`Upstream: ${CONFIG.upstreamOrigin}`);
});

async function handleApiProxy(req, res, requestUrl) {
  if (!isAllowedApiRoute(req.method || 'GET', requestUrl.pathname)) {
    sendJson(res, 404, {
      success: false,
      error: 'unsupported_api_route',
      data: {
        method: req.method,
        path: requestUrl.pathname,
        supported: apiRouteSummary(),
      },
    });
    return;
  }

  if (CONFIG.exposeProxyKey && req.headers.authorization !== `Bearer ${CONFIG.exposeProxyKey}`) {
    sendJson(res, 401, {
      success: false,
      error: 'proxy_key_required',
      message: 'Send Authorization: Bearer <GPTMAIL_PROXY_KEY>.',
    });
    return;
  }

  if (!consumeRateLimit(clientKey(req))) {
    sendJson(res, 429, {
      success: false,
      error: 'proxy_rate_limited',
      message: `Rate limit exceeded: ${CONFIG.rateLimitPerMinute} requests per minute.`,
    });
    return;
  }

  const body = await readBody(req);
  const authEmail = authEmailForRequest(requestUrl, body);
  const upstreamUrl = buildUpstreamUrl(requestUrl);
  let auth = await ensureBrowserAuth(authEmail);
  let headers = buildBrowserApiHeaders(req, body, auth);
  let response = await fetchWithTimeout(upstreamUrl, {
    method: req.method,
    headers,
    body: hasRequestBody(req.method, body) ? body : undefined,
    redirect: 'manual',
  });

  if (response.status === 401 || response.status === 403) {
    auth = await refreshBrowserAuth(authEmail);
    headers = buildBrowserApiHeaders(req, body, auth);
    response = await fetchWithTimeout(upstreamUrl, {
      method: req.method,
      headers,
      body: hasRequestBody(req.method, body) ? body : undefined,
      redirect: 'manual',
    });
  }

  await pipeFetchResponse(res, response, { api: true, requestUrl, authEmail });
}

async function handleWebProxy(req, res, requestUrl) {
  const body = await readBody(req);
  const upstreamUrl = buildUpstreamUrl(requestUrl);
  const headers = filterForwardHeaders(req.headers);
  applyBrowserHeaders(headers, 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');

  const response = await fetchWithTimeout(upstreamUrl, {
    method: req.method,
    headers,
    body: hasRequestBody(req.method, body) ? body : undefined,
    redirect: 'manual',
  });

  await pipeFetchResponse(res, response, { api: false });
}

async function handleHealth(req, res) {
  let upstream = {
    ok: false,
    status: 0,
    authSource: 'browser-page-token',
    email: null,
    error: null,
  };

  try {
    const auth = await ensureBrowserAuth(browserSession.auth.email);
    const headers = new Headers();
    applyBrowserHeaders(headers, 'application/json');
    if (auth.token) headers.set('x-inbox-token', auth.token);

    const response = await fetchWithTimeout(`${CONFIG.upstreamOrigin}/api/stats`, { headers });
    storeCookies(response.headers);
    upstream = {
      ok: response.ok,
      status: response.status,
      authSource: 'browser-page-token',
      email: auth.email || null,
      error: null,
    };
  } catch (error) {
    upstream.error = error instanceof Error ? error.message : String(error);
  }

  sendJson(res, upstream.ok ? 200 : 502, {
    success: upstream.ok,
    proxy: {
      name: 'gptmail-proxy',
      upstream: CONFIG.upstreamOrigin,
      browser_path: CONFIG.browserPath,
      cors_origin: CONFIG.corsOrigin,
      proxy_key_enabled: Boolean(CONFIG.exposeProxyKey),
      rate_limit_per_minute: CONFIG.rateLimitPerMinute,
    },
    upstream,
  });
}

function buildBrowserApiHeaders(req, body, auth) {
  const headers = filterForwardHeaders(req.headers);
  applyBrowserHeaders(headers, req.headers.accept || 'application/json, text/plain, */*');

  if (auth?.token) {
    headers.set('x-inbox-token', auth.token);
  }

  if (body.length > 0 && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  return headers;
}

async function ensureBrowserAuth(targetEmail) {
  await fetchBrowserBootstrap();
  const normalizedEmail = normalizeEmail(targetEmail);
  if (!shouldRefreshBrowserAuth(normalizedEmail)) {
    return browserSession.auth;
  }
  return refreshBrowserAuth(normalizedEmail);
}

async function fetchBrowserBootstrap() {
  if (browserSession.auth.token && browserSession.auth.expiresAt - currentUnix() > REFRESH_BUFFER_SECONDS) {
    return browserSession.auth;
  }

  if (browserSession.bootstrapPromise) {
    return browserSession.bootstrapPromise;
  }

  browserSession.bootstrapPromise = (async () => {
    const headers = new Headers();
    applyBrowserHeaders(headers, 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8');

    const response = await fetchWithTimeout(`${CONFIG.upstreamOrigin}${CONFIG.browserPath}`, {
      headers,
      redirect: 'follow',
    });
    storeCookies(response.headers);

    const html = await response.text();
    if (!response.ok) {
      throw new Error(`failed_to_bootstrap_browser_session:${response.status}`);
    }

    const auth = parseBootstrapAuth(html);
    syncBrowserAuth(auth);
    return browserSession.auth;
  })();

  try {
    return await browserSession.bootstrapPromise;
  } finally {
    browserSession.bootstrapPromise = null;
  }
}

async function refreshBrowserAuth(targetEmail) {
  const normalizedEmail = normalizeEmail(targetEmail || browserSession.auth.email);
  const promiseKey = normalizedEmail || '__blank__';
  const existing = browserSession.refreshPromises.get(promiseKey);
  if (existing) return existing;

  const promise = (async () => {
    await fetchBrowserBootstrap();

    const headers = new Headers();
    applyBrowserHeaders(headers, 'application/json, text/plain, */*');
    headers.set('content-type', 'application/json');

    const response = await fetchWithTimeout(`${CONFIG.upstreamOrigin}/api/inbox-token`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: normalizedEmail }),
      redirect: 'manual',
    });
    storeCookies(response.headers);

    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.success || !data?.auth) {
      const message = data?.error || `failed_to_refresh_browser_session:${response.status}`;
      throw new Error(message);
    }

    const auth = syncBrowserAuth(data.auth);
    return auth;
  })();

  browserSession.refreshPromises.set(promiseKey, promise);
  try {
    return await promise;
  } finally {
    browserSession.refreshPromises.delete(promiseKey);
  }
}

function shouldRefreshBrowserAuth(targetEmail) {
  if (!browserSession.auth.token) return true;
  if (browserSession.auth.expiresAt - currentUnix() <= REFRESH_BUFFER_SECONDS) return true;
  return Boolean(targetEmail) && browserSession.auth.email !== targetEmail;
}

function parseBootstrapAuth(html) {
  const match = html.match(/window\.__BROWSER_AUTH\s*=\s*(\{[\s\S]*?\});/);
  if (!match) {
    throw new Error('browser_auth_not_found');
  }

  try {
    return JSON.parse(match[1]);
  } catch (error) {
    throw new Error(`browser_auth_parse_failed:${error instanceof Error ? error.message : String(error)}`);
  }
}

function syncBrowserAuth(auth) {
  browserSession.auth = normalizeAuth(auth);
  return browserSession.auth;
}

function syncBrowserAuthFromPayload(payload) {
  if (payload?.auth) {
    syncBrowserAuth(payload.auth);
  }
}

function normalizeAuth(auth) {
  if (!auth || typeof auth !== 'object') {
    return { token: '', email: '', expiresAt: 0 };
  }

  return {
    token: typeof auth.token === 'string' ? auth.token : '',
    email: normalizeEmail(auth.email),
    expiresAt: Number(auth.expires_at || auth.expiresAt || 0) || 0,
  };
}

function authEmailForRequest(requestUrl, body) {
  const queryEmail = normalizeEmail(requestUrl.searchParams.get('email'));
  if (queryEmail) return queryEmail;

  const payload = parseJsonBody(body);
  const bodyEmail = normalizeEmail(payload?.email);
  if (bodyEmail) return bodyEmail;

  if (requestUrl.pathname.startsWith('/api/email/')) {
    const id = decodeURIComponent(requestUrl.pathname.split('/').pop() || '');
    return messageEmailCache.get(id) || browserSession.auth.email || '';
  }

  return browserSession.auth.email || '';
}

function rememberEmailIdsFromPayload(payload, fallbackEmail) {
  const normalizedEmail = normalizeEmail(fallbackEmail || payload?.auth?.email);
  if (!normalizedEmail) return;

  const emails = Array.isArray(payload?.data?.emails) ? payload.data.emails : [];
  for (const email of emails) {
    rememberMessageEmail(messageId(email), normalizedEmail);
  }

  rememberMessageEmail(messageId(payload?.data), normalizedEmail);
  pruneMessageEmailCache();
}

function rememberMessageEmail(id, email) {
  if (id === undefined || id === null || !email) return;
  messageEmailCache.set(String(id), normalizeEmail(email));
}

function messageId(message) {
  if (!message || typeof message !== 'object') return null;
  return message.id ?? message.email_id ?? message.message_id ?? message.mail_id ?? null;
}

function pruneMessageEmailCache() {
  if (messageEmailCache.size <= 5000) return;
  for (const key of messageEmailCache.keys()) {
    messageEmailCache.delete(key);
    if (messageEmailCache.size <= 4000) break;
  }
}

function parseJsonBody(body) {
  if (!body?.length) return null;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

function applyBrowserHeaders(headers, accept) {
  headers.set('accept', accept);
  headers.set('accept-language', 'zh-CN,zh;q=0.9,en;q=0.8');
  headers.set('host', new URL(CONFIG.upstreamOrigin).host);
  headers.set('origin', CONFIG.upstreamOrigin);
  headers.set('referer', `${CONFIG.upstreamOrigin}${CONFIG.browserPath}`);
  headers.set('user-agent', defaultUserAgent());

  const cookie = cookieHeader();
  if (cookie) {
    headers.set('cookie', cookie);
  }
}

function storeCookies(headers) {
  for (const value of getSetCookieValues(headers)) {
    const pair = value.split(';', 1)[0];
    const separator = pair.indexOf('=');
    if (separator <= 0) continue;

    const name = pair.slice(0, separator).trim();
    const cookieValue = pair.slice(separator + 1).trim();
    if (!name) continue;

    if (/;\s*max-age=0\b/i.test(value) || /;\s*expires=Thu, 01 Jan 1970/i.test(value)) {
      cookieJar.delete(name);
    } else {
      cookieJar.set(name, cookieValue);
    }
  }
}

function getSetCookieValues(headers) {
  if (typeof headers.getSetCookie === 'function') {
    return headers.getSetCookie();
  }

  const combined = headers.get('set-cookie');
  if (!combined) return [];
  return splitSetCookieHeader(combined);
}

function splitSetCookieHeader(value) {
  return value.split(/,(?=\s*[^;,\s]+=)/g).map((part) => part.trim()).filter(Boolean);
}

function cookieHeader() {
  return Array.from(cookieJar.entries()).map(([name, value]) => `${name}=${value}`).join('; ');
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('upstream_timeout')), CONFIG.requestTimeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function pipeFetchResponse(res, upstreamResponse, options) {
  storeCookies(upstreamResponse.headers);

  const headers = {};
  upstreamResponse.headers.forEach((value, key) => {
    if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) return;
    if (key.toLowerCase() === 'content-encoding') return;
    if (key.toLowerCase() === 'content-length') return;
    if (key.toLowerCase() === 'set-cookie') return;
    headers[key] = rewriteHeaderValue(key, value);
  });

  if (options.api) {
    addCorsHeaders(headers);
    const buffer = Buffer.from(await upstreamResponse.arrayBuffer());
    const contentType = upstreamResponse.headers.get('content-type') || '';
    const payload = parseJsonBuffer(buffer, contentType);
    if (payload) {
      syncBrowserAuthFromPayload(payload);
      rememberEmailIdsFromPayload(payload, options.authEmail);
    }
    headers['content-length'] = String(buffer.length);
    res.writeHead(upstreamResponse.status, headers);
    res.end(buffer);
    return;
  }

  const location = upstreamResponse.headers.get('location');
  if (location) {
    headers.location = rewriteLocation(location);
  }

  const contentType = upstreamResponse.headers.get('content-type') || '';
  if (contentType.includes('text/html')) {
    const html = await upstreamResponse.text();
    const rewritten = rewriteHtml(html);
    headers['content-length'] = String(Buffer.byteLength(rewritten));
    res.writeHead(upstreamResponse.status, headers);
    res.end(rewritten);
    return;
  }

  const buffer = Buffer.from(await upstreamResponse.arrayBuffer());
  headers['content-length'] = String(buffer.length);
  res.writeHead(upstreamResponse.status, headers);
  res.end(buffer);
}

function parseJsonBuffer(buffer, contentType) {
  if (!contentType.includes('application/json')) return null;
  try {
    return JSON.parse(buffer.toString('utf8'));
  } catch {
    return null;
  }
}

function buildUpstreamUrl(requestUrl) {
  return `${CONFIG.upstreamOrigin}${requestUrl.pathname}${requestUrl.search}`;
}

function filterForwardHeaders(inputHeaders) {
  const headers = new Headers();
  for (const [key, value] of Object.entries(inputHeaders)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (lower === 'content-length') continue;
    if (lower === 'authorization') continue;
    if (lower === 'cookie') continue;
    if (lower === 'x-api-key') continue;
    if (lower === 'x-inbox-token') continue;
    if (Array.isArray(value)) {
      headers.set(key, value.join(', '));
    } else if (typeof value === 'string') {
      headers.set(key, value);
    }
  }
  if (!headers.has('user-agent')) {
    headers.set('user-agent', defaultUserAgent());
  }
  return headers;
}

function rewriteHtml(html) {
  const upstream = CONFIG.upstreamOrigin;
  return html
    .replaceAll(`${upstream}/`, '/')
    .replaceAll('https://mail.chatgpt.org.uk/', '/')
    .replace(/<script>\s*if\('serviceWorker' in navigator\)[\s\S]*?<\/script>/, '');
}

function rewriteHeaderValue(key, value) {
  if (key.toLowerCase() === 'location') return rewriteLocation(value);
  return value;
}

function rewriteLocation(location) {
  try {
    const parsed = new URL(location, CONFIG.upstreamOrigin);
    if (parsed.origin === CONFIG.upstreamOrigin) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch {
    // Leave non-URL locations unchanged.
  }
  return location;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  sendCors(res);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendCors(res) {
  res.setHeader('access-control-allow-origin', CONFIG.corsOrigin);
  res.setHeader('access-control-allow-methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('access-control-allow-headers', 'Content-Type, Authorization, X-API-Key, X-Inbox-Token');
  res.setHeader('access-control-max-age', '3600');
}

function addCorsHeaders(headers) {
  headers['access-control-allow-origin'] = CONFIG.corsOrigin;
  headers['access-control-allow-methods'] = 'GET,POST,DELETE,OPTIONS';
  headers['access-control-allow-headers'] = 'Content-Type, Authorization, X-API-Key, X-Inbox-Token';
  headers['access-control-max-age'] = '3600';
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function hasRequestBody(method, body) {
  return !['GET', 'HEAD'].includes(String(method).toUpperCase()) && body.length > 0;
}

function isAllowedApiRoute(method, path) {
  return API_ROUTES.some((route) => route.method === method.toUpperCase() && route.pattern.test(path));
}

function apiRouteSummary() {
  return [
    'GET /api/generate-email',
    'POST /api/generate-email',
    'GET /api/emails?email=...',
    'GET /api/email/{id}',
    'DELETE /api/email/{id}',
    'DELETE /api/emails/clear?email=...',
    'GET /api/stats',
    'GET /api/statistics/24h',
    'GET /api/statistics/top-subjects',
    'GET /api/statistics/top-domains',
    'GET /api/statistics/top-senders',
  ];
}

function apiDocsPayload(req) {
  const baseUrl = publicBaseUrl(req);
  return {
    success: true,
    data: {
      name: 'GPTMail Proxy API',
      base_url: baseUrl,
      auth: CONFIG.exposeProxyKey ? 'Authorization: Bearer <GPTMAIL_PROXY_KEY>' : 'No client auth configured',
      upstream_auth: 'Browser page token (X-Inbox-Token)',
      upstream: CONFIG.upstreamOrigin,
      endpoints: apiRouteSummary(),
      examples: {
        generate: `curl '${baseUrl}/api/generate-email'`,
        generate_with_prefix: `curl -X POST '${baseUrl}/api/generate-email' -H 'Content-Type: application/json' -d '{"prefix":"demo"}'`,
        list: `curl '${baseUrl}/api/emails?email=demo@example.com'`,
        read: `curl '${baseUrl}/api/email/EMAIL_ID'`,
        delete_one: `curl -X DELETE '${baseUrl}/api/email/EMAIL_ID'`,
        clear: `curl -X DELETE '${baseUrl}/api/emails/clear?email=demo@example.com'`,
      },
    },
  };
}

function publicBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `${CONFIG.host}:${CONFIG.port}`;
  return `${proto}://${host}`;
}

function consumeRateLimit(key) {
  if (CONFIG.rateLimitPerMinute <= 0) return true;
  const now = Date.now();
  const minute = Math.floor(now / 60_000);
  const bucketKey = `${key}:${minute}`;
  const current = rateBuckets.get(bucketKey) || 0;
  if (current >= CONFIG.rateLimitPerMinute) return false;
  rateBuckets.set(bucketKey, current + 1);

  if (rateBuckets.size > 10_000) {
    for (const existingKey of rateBuckets.keys()) {
      if (!existingKey.endsWith(`:${minute}`)) rateBuckets.delete(existingKey);
    }
  }

  return true;
}

function clientKey(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
}

function logAccess(req, res, startedAt) {
  const elapsedMs = Date.now() - startedAt;
  console.log(`${clientKey(req)} ${req.method} ${req.url} ${res.statusCode} ${elapsedMs}ms`);
}

function defaultUserAgent() {
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizePath(value) {
  const pathValue = String(value || '/zh/');
  return pathValue.startsWith('/') ? pathValue : `/${pathValue}`;
}

function currentUnix() {
  return Math.floor(Date.now() / 1000);
}

function env(name, fallback) {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function intEnv(name, fallback) {
  const value = Number.parseInt(env(name, String(fallback)), 10);
  return Number.isFinite(value) ? value : fallback;
}

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, '');
}

function setupFileLogging(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const originalLog = console.log.bind(console);
  const originalError = console.error.bind(console);

  function write(level, args) {
    const line = `[${new Date().toISOString()}] ${level} ${util.format(...args)}\n`;
    fs.appendFile(filePath, line, () => {});
    return line;
  }

  console.log = (...args) => {
    write('INFO', args);
    originalLog(...args);
  };

  console.error = (...args) => {
    write('ERROR', args);
    originalError(...args);
  };
}

process.on('unhandledRejection', (reason) => {
  console.error('unhandled rejection', reason);
});

process.on('uncaughtException', (error) => {
  console.error('uncaught exception', error);
  process.exitCode = 1;
});
