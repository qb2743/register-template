import { BaseProvider, PROVIDER, type InboxData, type Message, type MessageDetail, type ProviderMeta } from './base.js';
import { getSetting } from '../db.js';
import { fetchWithTimeout } from '../utils.js';
import { createLogger } from '../logger.js';
import { errorMessage, UpstreamHttpError } from '../errors.js';

const log = createLogger('cfmail');

function cfmailApiBase(): string {
  const envUrl = process.env.CFMAIL_API_BASE || '';
  return (getSetting('cfmail_api_base', '') || envUrl || 'https://temp-email-api.awsl.uk').replace(/\/+$/, '');
}

function cfmailPassword(): string {
  return getSetting('cfmail_password', '') || process.env.CFMAIL_PASSWORD || '';
}

export class CfmailProvider extends BaseProvider {
  meta: ProviderMeta = {
    name: PROVIDER.CFMAIL,
    displayName: 'Cloudflare Temp Email',
    type: 'api',
    tier: 'free',
    trustLevel: 4,
    rateLimit: { createPerMinute: 20, pollPerMinute: 60 },
    retention: 'configurable',
    features: {
      customUsername: true,
      pollInbox: true,
      realtime: false,
      attachments: true,
    },
  };

  private domainCache: { domains: string[]; expiresAt: number } | null = null;

  async getDomains(): Promise<string[]> {
    if (this.domainCache && this.domainCache.expiresAt > Date.now()) {
      return this.domainCache.domains;
    }
    try {
      const base = cfmailApiBase();
      const res = await fetchWithTimeout(`${base}/open_api/settings`);
      if (!res.ok) return this.domainCache?.domains ?? [];
      const json = await res.json() as Record<string, unknown>;
      const domains = (json.domains as string[]) ?? (json.defaultDomains as string[]) ?? [];
      if (domains.length > 0) {
        this.domainCache = { domains, expiresAt: Date.now() + 10 * 60 * 1000 };
      }
      return domains;
    } catch (e) {
      log.warn('failed to fetch cfmail domains', { error: errorMessage(e) });
      return this.domainCache?.domains ?? [];
    }
  }

  async createInbox(opts?: { domain?: string; username?: string }): Promise<InboxData> {
    const base = cfmailApiBase();
    const password = cfmailPassword();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (password) headers['x-custom-auth'] = password;

    const name = opts?.username ?? `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const body: Record<string, unknown> = { name };
    if (opts?.domain) body.domain = opts.domain;

    const res = await fetchWithTimeout(`${base}/api/new_address`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new UpstreamHttpError(
        `Cloudflare Temp Email 创建邮箱失败: ${res.status} ${text.slice(0, 200)}`,
        res.status,
        res.headers.get('Retry-After'),
      );
    }

    const json = await res.json() as { jwt?: string; address?: string; address_id?: number };
    if (!json.jwt || !json.address) {
      throw new Error('Cloudflare Temp Email 创建邮箱失败: 未返回地址或 JWT');
    }

    return {
      address: json.address,
      authData: { jwt: json.jwt, addressId: String(json.address_id ?? '') },
      provider: this.meta.name,
      apiBase: base,
    };
  }

  private mailHeaders(inbox: InboxData): Record<string, string> {
    const h: Record<string, string> = { Authorization: `Bearer ${inbox.authData.jwt}` };
    const password = cfmailPassword();
    if (password) h['x-custom-auth'] = password;
    return h;
  }

  async getMessages(inbox: InboxData): Promise<Message[]> {
    const base = inbox.apiBase || cfmailApiBase();

    const res = await fetchWithTimeout(`${base}/api/parsed_mails?limit=20&offset=0`, {
      headers: this.mailHeaders(inbox),
    });
    if (!res.ok) return [];

    const json = await res.json() as { results?: Record<string, unknown>[] };
    if (!json.results) return [];

    return json.results.map((m) => ({
      id: String(m.id ?? ''),
      from: String(m.sender ?? m.from ?? ''),
      subject: String(m.subject ?? ''),
      excerpt: String(m.text ?? '').slice(0, 200),
      receivedAt: String(m.created_at ?? ''),
    }));
  }

  async getMessage(inbox: InboxData, messageId: string): Promise<MessageDetail> {
    const base = inbox.apiBase || cfmailApiBase();

    const res = await fetchWithTimeout(`${base}/api/parsed_mail/${messageId}`, {
      headers: this.mailHeaders(inbox),
    });
    if (!res.ok) throw new Error(`Cloudflare Temp Email 获取邮件失败: ${res.status}`);

    const m = await res.json() as Record<string, unknown>;

    return {
      id: String(m.id ?? messageId),
      from: String(m.sender ?? m.from ?? ''),
      subject: String(m.subject ?? ''),
      excerpt: String(m.text ?? '').slice(0, 200),
      receivedAt: String(m.created_at ?? ''),
      text: String(m.text ?? ''),
      html: String(m.html ?? ''),
    };
  }

  async deleteInbox(inbox: InboxData): Promise<void> {
    const base = inbox.apiBase || cfmailApiBase();
    await fetchWithTimeout(`${base}/api/delete_address`, {
      method: 'DELETE',
      headers: this.mailHeaders(inbox),
    }).catch((e: unknown) => {
      log.warn('failed to delete cfmail address', { address: inbox.address, error: errorMessage(e) });
    });
  }
}
