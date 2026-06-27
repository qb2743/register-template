import { BaseProvider, PROVIDER, type InboxData, type Message, type MessageDetail, type ProviderDomainMode, type ProviderMeta } from './base.js';
import { getDb, getSetting } from '../db.js';
import { fetchWithTimeout } from '../utils.js';
import { createLogger } from '../logger.js';
import { errorMessage, UpstreamHttpError } from '../errors.js';

const log = createLogger('gptmail');

interface GptmailResponse {
  success?: boolean;
  data?: Record<string, unknown>;
  auth?: { token?: string; email?: string; expires_at?: number };
  error?: string;
}

function gptmailProxyUrl(): string {
  const envUrl = process.env.GPTMAIL_PROXY_URL || '';
  return (getSetting('gptmail_proxy_url', '') || envUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');
}

function gptmailProxyKey(): string {
  return getSetting('gptmail_proxy_key', '') || process.env.GPTMAIL_PROXY_KEY || '';
}

function authHeaders(): Record<string, string> {
  const key = gptmailProxyKey();
  if (key) return { Authorization: `Bearer ${key}` };
  return {};
}

export class GptmailProvider extends BaseProvider {
  meta: ProviderMeta = {
    name: PROVIDER.GPTMAIL,
    displayName: 'GPTMail',
    type: 'api',
    tier: 'free',
    trustLevel: 3,
    rateLimit: { createPerMinute: 30, pollPerMinute: 60 },
    retention: '~1h',
    features: {
      customUsername: false,
      pollInbox: true,
      realtime: false,
      attachments: false,
    },
  };

  getDomainMode(): ProviderDomainMode {
    return 'from_create';
  }

  async getDomains(): Promise<string[]> {
    return [];
  }

  async createInbox(opts?: { username?: string }): Promise<InboxData> {
    const base = gptmailProxyUrl();
    const body: Record<string, string> = {};
    if (opts?.username) body.prefix = opts.username;

    const res = await fetchWithTimeout(`${base}/api/generate-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new UpstreamHttpError(
        `GPTMail 创建邮箱失败: ${res.status} ${text.slice(0, 100)}`,
        res.status,
        res.headers.get('Retry-After'),
      );
    }

    const json = await res.json() as GptmailResponse;
    const email = json.data?.email as string
      ?? json.auth?.email
      ?? json.data?.address as string;
    if (!email) throw new Error('GPTMail 创建邮箱失败: 未返回邮箱地址');

    const token = json.auth?.token ?? json.data?.token as string ?? '';
    const expiresAtRaw = json.auth?.expires_at;
    const expiresAt = expiresAtRaw
      ? new Date(expiresAtRaw * 1000).toISOString()
      : undefined;

    return {
      address: email,
      authData: { email, token, proxyBase: base },
      provider: this.meta.name,
      apiBase: base,
      expiresAt,
    };
  }

  async getMessages(inbox: InboxData): Promise<Message[]> {
    const base = inbox.apiBase || gptmailProxyUrl();
    const addr = encodeURIComponent(inbox.address);

    const res = await fetchWithTimeout(`${base}/api/emails?email=${addr}`, {
      headers: authHeaders(),
    });
    if (!res.ok) return [];

    const json = await res.json() as GptmailResponse;
    const emails = json.data?.emails as Record<string, unknown>[]
      ?? json.data?.messages as Record<string, unknown>[]
      ?? (Array.isArray(json.data) ? json.data as Record<string, unknown>[] : []);

    return emails.map((m) => ({
      id: String(m.id ?? m.email_id ?? m.message_id ?? ''),
      from: String(m.from ?? (m.sender && typeof m.sender === 'object' ? (m.sender as Record<string, unknown>).address : m.sender) ?? ''),
      subject: String(m.subject ?? ''),
      excerpt: String(m.intro ?? m.excerpt ?? m.preview ?? ''),
      receivedAt: String(m.date ?? m.createdAt ?? m.received_at ?? ''),
    }));
  }

  async getMessage(inbox: InboxData, messageId: string): Promise<MessageDetail> {
    const base = inbox.apiBase || gptmailProxyUrl();
    const addr = encodeURIComponent(inbox.address);

    const res = await fetchWithTimeout(`${base}/api/email/${messageId}?email=${addr}`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error(`GPTMail 获取邮件失败: ${res.status}`);

    const json = await res.json() as GptmailResponse;
    const m = (json.data ?? json) as Record<string, unknown>;

    return {
      id: String(m.id ?? messageId),
      from: String(m.from ?? ''),
      subject: String(m.subject ?? ''),
      excerpt: String(m.intro ?? m.excerpt ?? ''),
      receivedAt: String(m.date ?? m.createdAt ?? ''),
      text: String(m.text ?? m.body ?? ''),
      html: String(m.html ?? ''),
    };
  }

  async deleteInbox(inbox: InboxData): Promise<void> {
    const base = inbox.apiBase || gptmailProxyUrl();
    const addr = encodeURIComponent(inbox.address);
    await fetchWithTimeout(`${base}/api/emails/clear?email=${addr}`, {
      method: 'DELETE',
      headers: authHeaders(),
    }).catch((e: unknown) => {
      log.warn('failed to clear GPTMail inbox', { address: inbox.address, error: errorMessage(e) });
    });
  }
}
