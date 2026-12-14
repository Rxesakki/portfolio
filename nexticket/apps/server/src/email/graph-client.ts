import { createHash } from 'node:crypto';

/**
 * Minimal Microsoft Graph client for mailbox sync (Module 03).
 *
 * - App-only OAuth2 (client credentials). Tokens are cached in memory per tenant + client
 *   and refreshed early; a 401 from Graph forces one refresh and retry ("automatic reconnection").
 * - Read-only on mailboxes: the client has no method that moves, deletes, flags or marks mail.
 *   The only writes are outbound mail: sendMail and reply/reply-all/forward (which create a new
 *   message and leave the original untouched).
 * - The bearer token is only ever sent to the configured GRAPH_API_URL. Paging links returned
 *   by Graph (nextLink/deltaLink) are checked against it before they are followed.
 * - Throttling (429) and transient errors (502/503/504, network) are retried with Retry-After
 *   or exponential backoff, a bounded number of times.
 */

export interface GraphCredentials {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

export type GraphErrorKind = 'auth' | 'forbidden' | 'not_found' | 'gone' | 'throttled' | 'server' | 'network' | 'invalid';

export class GraphError extends Error {
  constructor(
    public readonly kind: GraphErrorKind,
    message: string,
    public readonly status?: number,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'GraphError';
  }
}

export interface GraphRecipient {
  name: string | null;
  address: string;
}

export interface GraphMessage {
  id: string;
  internetMessageId: string | null;
  conversationId: string | null;
  subject: string | null;
  from: GraphRecipient | null;
  to: GraphRecipient[];
  cc: GraphRecipient[];
  receivedAt: Date;
  importance: 'LOW' | 'NORMAL' | 'HIGH';
  categories: string[];
  hasAttachments: boolean;
  isRead: boolean;
}

export interface DeltaPage {
  messages: GraphMessage[];
  removed: number;
  nextLink: string | null;
  deltaLink: string | null;
}

export interface GraphMessageContent {
  message: GraphMessage;
  bodyType: 'html' | 'text';
  body: string;
  /** Only the part of the message that is new in the conversation (no quoted history). */
  uniqueBodyType: 'html' | 'text';
  uniqueBody: string | null;
  headers: Map<string, string>;
}

export interface GraphAttachmentInfo {
  id: string;
  name: string | null;
  contentType: string | null;
  size: number;
  isInline: boolean;
  /** file = real file; item = attached email/event; reference = cloud link (OneDrive). */
  kind: 'file' | 'item' | 'reference';
}

export interface GraphFolder {
  id: string;
  displayName: string;
  totalItemCount: number | null;
  unreadItemCount: number | null;
  childFolderCount: number | null;
}

export interface GraphClientOptions {
  apiUrl: string;
  loginUrl: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
}

const MESSAGE_FIELDS = [
  'id', 'internetMessageId', 'conversationId', 'subject', 'from', 'sender', 'toRecipients', 'ccRecipients',
  'receivedDateTime', 'importance', 'categories', 'hasAttachments', 'isRead',
].join(',');

const CONTENT_FIELDS = `${MESSAGE_FIELDS},body,uniqueBody,internetMessageHeaders`;

const PAGE_SIZE = 50;
const MAX_RETRY_WAIT_MS = 60_000;

/** Tenant: GUID or a verified domain. Client: GUID. Checked before they go into a URL. */
export const TENANT_ID_PATTERN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)$/i;
export const CLIENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function recipient(v: unknown): GraphRecipient | null {
  const e = (v as { emailAddress?: { name?: string; address?: string } } | null)?.emailAddress;
  if (!e?.address) return null;
  return { name: e.name?.trim() || null, address: e.address.trim().toLowerCase() };
}

function recipients(v: unknown): GraphRecipient[] {
  return Array.isArray(v) ? v.map(recipient).filter((r): r is GraphRecipient => r !== null) : [];
}

export function mapMessage(m: Record<string, unknown>): GraphMessage {
  const importance = String(m.importance ?? 'normal').toUpperCase();
  const received = new Date(String(m.receivedDateTime ?? ''));
  return {
    id: String(m.id),
    internetMessageId: typeof m.internetMessageId === 'string' && m.internetMessageId ? m.internetMessageId : null,
    conversationId: typeof m.conversationId === 'string' && m.conversationId ? m.conversationId : null,
    subject: typeof m.subject === 'string' ? m.subject : null,
    // "from" is who the mail is from; "sender" differs only for send-on-behalf. Prefer from.
    from: recipient(m.from) ?? recipient(m.sender),
    to: recipients(m.toRecipients),
    cc: recipients(m.ccRecipients),
    receivedAt: Number.isNaN(received.getTime()) ? new Date() : received,
    importance: importance === 'LOW' || importance === 'HIGH' ? importance : 'NORMAL',
    categories: Array.isArray(m.categories) ? m.categories.map(String) : [],
    hasAttachments: m.hasAttachments === true,
    isRead: m.isRead === true,
  };
}

function aadCode(description: unknown): string | undefined {
  return typeof description === 'string' ? /AADSTS\d+/.exec(description)?.[0] : undefined;
}

export class GraphClient {
  private readonly apiUrl: string;
  private readonly loginUrl: string;
  private readonly scope: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(opts: GraphClientOptions) {
    this.apiUrl = opts.apiUrl.replace(/\/+$/, '');
    this.loginUrl = opts.loginUrl.replace(/\/+$/, '');
    this.scope = `${new URL(this.apiUrl).origin}/.default`;
    this.fetchImpl = opts.fetch ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 3;
  }

  /** Drops cached tokens for these credentials (after the secret is changed). */
  forget(creds: Pick<GraphCredentials, 'tenantId' | 'clientId'>): void {
    const prefix = `${creds.tenantId}|${creds.clientId}|`.toLowerCase();
    for (const key of this.tokens.keys()) if (key.startsWith(prefix)) this.tokens.delete(key);
  }

  /**
   * Cache key includes a hash of the secret: two mailboxes with the same app registration
   * but different secrets must each prove their own secret (a wrong one must not ride on a
   * token another mailbox obtained).
   */
  private cacheKey(creds: GraphCredentials): string {
    const secretHash = createHash('sha256').update(creds.clientSecret).digest('hex');
    return `${creds.tenantId}|${creds.clientId}|${secretHash}`.toLowerCase();
  }

  private async fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs), redirect: 'error' });
      } catch (err) {
        if (attempt >= this.maxRetries) {
          const reason = (err as Error).name === 'TimeoutError' ? 'timed out' : 'could not connect';
          throw new GraphError('network', `Microsoft 365 ${reason}`);
        }
        await this.sleep(Math.min(1000 * 2 ** attempt, MAX_RETRY_WAIT_MS));
        continue;
      }
      if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < this.maxRetries) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const wait = Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter * 1000 : 1000 * 2 ** attempt;
        await res.body?.cancel();
        await this.sleep(Math.min(wait, MAX_RETRY_WAIT_MS));
        continue;
      }
      return res;
    }
  }

  async getToken(creds: GraphCredentials, force = false): Promise<string> {
    if (!TENANT_ID_PATTERN.test(creds.tenantId) || !CLIENT_ID_PATTERN.test(creds.clientId)) {
      throw new GraphError('invalid', 'Tenant or client id is not valid');
    }
    const key = this.cacheKey(creds);
    const cached = this.tokens.get(key);
    if (!force && cached && cached.expiresAt > Date.now()) return cached.token;

    const res = await this.fetchWithRetry(`${this.loginUrl}/${encodeURIComponent(creds.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        scope: this.scope,
        grant_type: 'client_credentials',
      }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof body.access_token !== 'string') {
      // Only the OAuth error code and the AADSTS number are kept; descriptions carry trace ids.
      const code = typeof body.error === 'string' ? body.error : `http_${res.status}`;
      const aad = aadCode(body.error_description);
      const hint =
        code === 'invalid_client' ? 'the client secret is wrong or expired'
          : code === 'unauthorized_client' || code === 'invalid_request' ? 'the app registration or tenant id is wrong'
            : 'check the tenant id, client id and client secret';
      throw new GraphError('auth', `Microsoft sign-in failed (${code}${aad ? `, ${aad}` : ''}): ${hint}`, res.status, code);
    }
    const ttl = Math.max(60, Number(body.expires_in) || 3600);
    this.tokens.set(key, { token: body.access_token, expiresAt: Date.now() + (ttl - 120) * 1000 });
    return body.access_token;
  }

  /** Throws unless the link points at the configured Graph endpoint (checked before a link is stored). */
  assertGraphLink(url: string): void {
    if (!url.startsWith(`${this.apiUrl}/`)) throw new GraphError('invalid', 'Refusing to follow a link outside Microsoft Graph');
  }

  private resolve(pathOrUrl: string): string {
    if (/^https?:\/\//i.test(pathOrUrl)) {
      // Never send the token anywhere but Graph, whatever a response told us to follow.
      if (!pathOrUrl.startsWith(`${this.apiUrl}/`)) throw new GraphError('invalid', 'Refusing to follow a link outside Microsoft Graph');
      return pathOrUrl;
    }
    return `${this.apiUrl}${pathOrUrl}`;
  }

  async request(
    creds: GraphCredentials,
    method: 'GET' | 'POST',
    pathOrUrl: string,
    opts: { body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; data: Record<string, unknown> }> {
    const url = this.resolve(pathOrUrl);
    for (let authAttempt = 0; ; authAttempt++) {
      const token = await this.getToken(creds, authAttempt > 0);
      const res = await this.fetchWithRetry(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...opts.headers,
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      if (res.status === 401 && authAttempt === 0) {
        await res.body?.cancel();
        continue; // token revoked or expired early: get a fresh one once
      }
      const text = await res.text();
      let data: Record<string, unknown> = {};
      if (text) {
        try {
          data = JSON.parse(text) as Record<string, unknown>;
        } catch {
          data = {};
        }
      }
      if (res.ok) return { status: res.status, data };

      const err = (data.error ?? {}) as { code?: string };
      const code = typeof err.code === 'string' ? err.code : undefined;
      const tag = code ? ` (${code})` : '';
      switch (true) {
        case res.status === 401:
          throw new GraphError('auth', `Microsoft 365 rejected the app's credentials${tag}`, 401, code);
        case res.status === 403:
          throw new GraphError('forbidden', `Access denied${tag}: grant the app Mail.Read (and Mail.Send for outbound mail) with admin consent, and allow this mailbox in the application access policy`, 403, code);
        case res.status === 404:
          throw new GraphError('not_found', `Mailbox or folder not found${tag}`, 404, code);
        case res.status === 410 || code === 'SyncStateNotFound' || code === 'resyncRequired':
          throw new GraphError('gone', `Sync state expired${tag}`, res.status, code);
        case res.status === 429:
          throw new GraphError('throttled', 'Microsoft 365 is throttling requests; will retry later', 429, code);
        case res.status >= 500:
          throw new GraphError('server', `Microsoft 365 returned ${res.status}${tag}`, res.status, code);
        default:
          throw new GraphError('invalid', `Microsoft 365 rejected the request (${res.status})${tag}`, res.status, code);
      }
    }
  }

  private mailboxPath(mailbox: string): string {
    return `/users/${encodeURIComponent(mailbox)}`;
  }

  /** Folder id as Graph expects it in a path ('inbox' is a well-known name). */
  private folderPath(folderId: string | null): string {
    return encodeURIComponent(folderId ?? 'inbox');
  }

  async getFolder(creds: GraphCredentials, mailbox: string, folderId: string | null): Promise<GraphFolder> {
    const { data } = await this.request(
      creds, 'GET',
      `${this.mailboxPath(mailbox)}/mailFolders/${this.folderPath(folderId)}?$select=id,displayName,totalItemCount,unreadItemCount,childFolderCount`,
    );
    return toFolder(data);
  }

  /** Top-level folders, or the children of parentId. */
  async listFolders(creds: GraphCredentials, mailbox: string, parentId?: string): Promise<GraphFolder[]> {
    const base = parentId
      ? `${this.mailboxPath(mailbox)}/mailFolders/${encodeURIComponent(parentId)}/childFolders`
      : `${this.mailboxPath(mailbox)}/mailFolders`;
    const out: GraphFolder[] = [];
    let next: string | null = `${base}?$top=100&$select=id,displayName,totalItemCount,unreadItemCount,childFolderCount`;
    for (let pages = 0; next && pages < 20; pages++) {
      const { data }: { data: Record<string, unknown> } = await this.request(creds, 'GET', next);
      for (const f of (data.value as Record<string, unknown>[] | undefined) ?? []) out.push(toFolder(f));
      next = typeof data['@odata.nextLink'] === 'string' ? data['@odata.nextLink'] : null;
    }
    return out;
  }

  /** First delta request for a folder, limited to mail received since `since`. */
  initialDeltaUrl(mailbox: string, folderId: string | null, since: Date): string {
    const filter = encodeURIComponent(`receivedDateTime ge ${since.toISOString().replace(/\.\d{3}Z$/, 'Z')}`);
    return `${this.apiUrl}${this.mailboxPath(mailbox)}/mailFolders/${this.folderPath(folderId)}/messages/delta?$select=${MESSAGE_FIELDS}&$filter=${filter}`;
  }

  /** One page of a message delta query. Deleted/moved messages arrive as @removed and are only counted. */
  async deltaPage(creds: GraphCredentials, url: string): Promise<DeltaPage> {
    const { data } = await this.request(creds, 'GET', url, { headers: { prefer: `odata.maxpagesize=${PAGE_SIZE}` } });
    const items = (data.value as Record<string, unknown>[] | undefined) ?? [];
    const messages: GraphMessage[] = [];
    let removed = 0;
    for (const item of items) {
      if (item['@removed'] || typeof item.id !== 'string') removed++;
      else messages.push(mapMessage(item));
    }
    const link = (k: string) => (typeof data[k] === 'string' ? (data[k] as string) : null);
    return { messages, removed, nextLink: link('@odata.nextLink'), deltaLink: link('@odata.deltaLink') };
  }

  /** Internet headers of one message, keyed by lower-case name (Graph omits them from delta results). */
  async getMessageHeaders(creds: GraphCredentials, mailbox: string, messageId: string): Promise<Map<string, string>> {
    const { data } = await this.request(
      creds, 'GET', `${this.mailboxPath(mailbox)}/messages/${encodeURIComponent(messageId)}?$select=internetMessageHeaders`,
    );
    return parseHeaders(data.internetMessageHeaders);
  }

  /** Body (HTML or text), the reply-only part, recipients and headers of one message. */
  async getMessageContent(creds: GraphCredentials, mailbox: string, messageId: string): Promise<GraphMessageContent> {
    const { data } = await this.request(
      creds, 'GET',
      `${this.mailboxPath(mailbox)}/messages/${encodeURIComponent(messageId)}?$select=${CONTENT_FIELDS}`,
    );
    const body = (data.body ?? {}) as { contentType?: string; content?: string };
    const unique = (data.uniqueBody ?? null) as { contentType?: string; content?: string } | null;
    return {
      message: mapMessage(data),
      bodyType: String(body.contentType ?? 'text').toLowerCase() === 'html' ? 'html' : 'text',
      body: typeof body.content === 'string' ? body.content : '',
      uniqueBodyType: unique && String(unique.contentType ?? 'text').toLowerCase() === 'html' ? 'html' : 'text',
      uniqueBody: unique && typeof unique.content === 'string' ? unique.content : null,
      headers: parseHeaders(data.internetMessageHeaders),
    };
  }

  /** Attachment metadata only (no content), so a huge attachment isn't downloaded just to be rejected. */
  async listAttachments(creds: GraphCredentials, mailbox: string, messageId: string): Promise<GraphAttachmentInfo[]> {
    const { data } = await this.request(
      creds, 'GET',
      `${this.mailboxPath(mailbox)}/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,contentType,size,isInline`,
    );
    return ((data.value as Record<string, unknown>[] | undefined) ?? []).map((a) => ({
      id: String(a.id),
      name: typeof a.name === 'string' ? a.name : null,
      contentType: typeof a.contentType === 'string' ? a.contentType : null,
      size: typeof a.size === 'number' ? a.size : 0,
      isInline: a.isInline === true,
      kind: attachmentKind(a['@odata.type']),
    }));
  }

  /** One file attachment with its bytes. */
  async getFileAttachment(creds: GraphCredentials, mailbox: string, messageId: string, attachmentId: string): Promise<{ bytes: Buffer; contentId: string | null; kind: GraphAttachmentInfo['kind'] }> {
    const { data } = await this.request(
      creds, 'GET',
      `${this.mailboxPath(mailbox)}/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
    const kind = attachmentKind(data['@odata.type']);
    if (kind !== 'file' || typeof data.contentBytes !== 'string') return { bytes: Buffer.alloc(0), contentId: null, kind };
    return {
      bytes: Buffer.from(data.contentBytes, 'base64'),
      contentId: typeof data.contentId === 'string' && data.contentId ? data.contentId.slice(0, 255) : null,
      kind,
    };
  }

  async sendMail(creds: GraphCredentials, sender: string, mail: OutboundMail): Promise<void> {
    await this.request(creds, 'POST', `${this.mailboxPath(sender)}/sendMail`, {
      body: { message: outboundMessage(mail), saveToSentItems: mail.saveToSentItems ?? true },
    });
  }

  /**
   * Reply, reply-all or forward to a message in the mailbox. Graph builds the reply on the
   * original, so the thread (In-Reply-To, References, conversation) is kept. The original is
   * not changed. Recipients and body are always given explicitly: what was approved is what goes.
   */
  async replyTo(
    creds: GraphCredentials,
    mailbox: string,
    messageId: string,
    action: 'reply' | 'replyAll' | 'forward',
    mail: OutboundMail,
  ): Promise<void> {
    await this.request(creds, 'POST', `${this.mailboxPath(mailbox)}/messages/${encodeURIComponent(messageId)}/${action}`, {
      body: { message: outboundMessage(mail) },
    });
  }

}

/** Header list to a map keyed by lower-case name. The first occurrence wins (Received repeats). */
function parseHeaders(list: unknown): Map<string, string> {
  const headers = new Map<string, string>();
  for (const h of (Array.isArray(list) ? list : []) as { name?: string; value?: string }[]) {
    if (!h?.name) continue;
    const name = h.name.toLowerCase();
    if (!headers.has(name)) headers.set(name, String(h.value ?? ''));
  }
  return headers;
}

function attachmentKind(t: unknown): GraphAttachmentInfo['kind'] {
  if (t === '#microsoft.graph.fileAttachment') return 'file';
  if (t === '#microsoft.graph.itemAttachment') return 'item';
  if (t === '#microsoft.graph.referenceAttachment') return 'reference';
  return 'file';
}

export interface OutboundAttachment {
  name: string;
  contentType: string;
  bytes: Buffer;
}

export interface OutboundMail {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text?: string;
  html?: string;
  attachments?: OutboundAttachment[];
  saveToSentItems?: boolean;
}

function outboundMessage(mail: OutboundMail): Record<string, unknown> {
  const list = (addrs: string[] = []) => addrs.map((address) => ({ emailAddress: { address } }));
  return {
    subject: mail.subject,
    body: mail.html !== undefined ? { contentType: 'HTML', content: mail.html } : { contentType: 'Text', content: mail.text ?? '' },
    toRecipients: list(mail.to),
    ccRecipients: list(mail.cc),
    bccRecipients: list(mail.bcc),
    ...(mail.attachments?.length
      ? {
          attachments: mail.attachments.map((a) => ({
            '@odata.type': '#microsoft.graph.fileAttachment',
            name: a.name,
            contentType: a.contentType,
            contentBytes: a.bytes.toString('base64'),
          })),
        }
      : {}),
  };
}

function toFolder(f: Record<string, unknown>): GraphFolder {
  const n = (v: unknown) => (typeof v === 'number' ? v : null);
  return {
    id: String(f.id),
    displayName: String(f.displayName ?? ''),
    totalItemCount: n(f.totalItemCount),
    unreadItemCount: n(f.unreadItemCount),
    childFolderCount: n(f.childFolderCount),
  };
}
