import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express, { type Request, type Response } from 'express';

/**
 * In-process stand-in for Microsoft Graph + the Microsoft identity platform, enough for
 * NexTicket's mailbox sync: client-credentials tokens, mail folders, message delta queries
 * with paging and delta links, message headers and sendMail. It enforces bearer tokens and
 * lets tests inject throttling, outages, revoked tokens and expired sync state.
 */

export interface FakeMessage {
  id: string;
  folderId: string;
  internetMessageId: string | null;
  conversationId: string;
  subject: string;
  from: { name: string; address: string } | null;
  to: string[];
  receivedDateTime: string;
  importance: 'low' | 'normal' | 'high';
  categories: string[];
  hasAttachments: boolean;
  isRead: boolean;
  headers: { name: string; value: string }[];
  cc: string[];
  body: { contentType: 'html' | 'text'; content: string };
  /** Reply-only part; null means Graph returned no uniqueBody. */
  uniqueBody: { contentType: 'html' | 'text'; content: string } | null;
  attachments: FakeAttachment[];
  changeSeq: number;
}

export interface FakeAttachment {
  id: string;
  name: string;
  contentType: string;
  bytes: Buffer;
  isInline: boolean;
  contentId?: string;
  kind?: 'file' | 'item' | 'reference';
  /** Reported size, when a test wants it to differ from bytes.length. */
  size?: number;
}

const ODATA_TYPE = { file: '#microsoft.graph.fileAttachment', item: '#microsoft.graph.itemAttachment', reference: '#microsoft.graph.referenceAttachment' };

interface FakeFolder { id: string; displayName: string; parentId: string | null }

export interface RecordedRequest { method: string; path: string; authorized: boolean; host: string }

interface Injection {
  match: (req: Request) => boolean;
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  times: number;
}

export const TENANT = '11111111-2222-4333-8444-555555555555';
export const CLIENT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
export const SECRET = `fake-secret-${randomBytes(12).toString('hex')}`;

export class FakeGraph {
  readonly requests: RecordedRequest[] = [];
  readonly sent: { mailbox: string; body: any; action?: 'reply' | 'replyAll' | 'forward'; messageId?: string }[] = [];
  readonly issuedTokens = new Set<string>();
  readonly attachmentDownloads: string[] = [];
  pageSize = 50;
  /** Mailboxes the app registration is not allowed to read (application access policy). */
  readonly forbidden = new Set<string>();
  /** Delay added to delta responses, to keep a sync running while a test probes it. */
  deltaDelayMs = 0;
  /** If set, the next delta page's nextLink points here instead of at Graph. */
  hijackNextLink: string | null = null;
  private server!: Server;
  private seq = 0;
  private deltaGeneration = 1;
  private readonly mailboxes = new Map<string, { folders: FakeFolder[]; messages: FakeMessage[] }>();
  private readonly injections: Injection[] = [];
  url = '';

  async start(): Promise<void> {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json({ limit: '10mb' }));
    app.use((req, _res, next) => {
      const token = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
      this.requests.push({ method: req.method, path: req.path, authorized: !!token && this.issuedTokens.has(token), host: req.get('host') ?? '' });
      next();
    });
    app.use((req, res, next) => {
      const i = this.injections.findIndex((x) => x.times > 0 && x.match(req));
      if (i === -1) return next();
      const inj = this.injections[i]!;
      inj.times--;
      for (const [k, v] of Object.entries(inj.headers ?? {})) res.setHeader(k, v);
      res.status(inj.status).json(inj.body ?? { error: { code: 'Injected', message: 'injected failure' } });
    });

    app.post('/:tenant/oauth2/v2.0/token', (req, res) => {
      const b = req.body as Record<string, string>;
      if (req.params.tenant !== TENANT) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'AADSTS90002: Tenant not found. Trace ID: x' });
      }
      if (b.grant_type !== 'client_credentials' || !b.scope?.endsWith('/.default')) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'bad grant' });
      }
      if (b.client_id !== CLIENT) return res.status(400).json({ error: 'unauthorized_client', error_description: 'AADSTS700016: app not found' });
      if (b.client_secret !== SECRET) {
        return res.status(401).json({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided. Trace ID: abc' });
      }
      const token = `tok-${randomBytes(16).toString('hex')}`;
      this.issuedTokens.add(token);
      res.json({ token_type: 'Bearer', expires_in: 3599, access_token: token });
    });

    const graph = express.Router();
    graph.use((req, res, next) => {
      const token = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
      if (!token || !this.issuedTokens.has(token)) {
        return res.status(401).json({ error: { code: 'InvalidAuthenticationToken', message: 'Access token is empty or invalid.' } });
      }
      next();
    });
    const mailboxOf = (req: Request, res: Response) => {
      const mb = String(req.params.mb).toLowerCase();
      if (this.forbidden.has(mb)) {
        res.status(403).json({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } });
        return null;
      }
      const m = this.mailboxes.get(mb);
      if (!m) {
        res.status(404).json({ error: { code: 'ErrorInvalidUser', message: 'The requested user is invalid.' } });
        return null;
      }
      return m;
    };
    const folderOf = (m: { folders: FakeFolder[] }, id: string) =>
      m.folders.find((f) => f.id === id || (id.toLowerCase() === 'inbox' && f.displayName === 'Inbox'));
    const folderJson = (m: { folders: FakeFolder[]; messages: FakeMessage[] }, f: FakeFolder) => ({
      id: f.id,
      displayName: f.displayName,
      totalItemCount: m.messages.filter((x) => x.folderId === f.id).length,
      unreadItemCount: m.messages.filter((x) => x.folderId === f.id && !x.isRead).length,
      childFolderCount: m.folders.filter((c) => c.parentId === f.id).length,
    });

    graph.get('/users/:mb/mailFolders', (req, res) => {
      const m = mailboxOf(req, res);
      if (m) res.json({ value: m.folders.filter((f) => f.parentId === null).map((f) => folderJson(m, f)) });
    });
    graph.get('/users/:mb/mailFolders/:folder/childFolders', (req, res) => {
      const m = mailboxOf(req, res);
      if (!m) return;
      const f = folderOf(m, String(req.params.folder));
      if (!f) return res.status(404).json({ error: { code: 'ErrorItemNotFound', message: 'not found' } });
      res.json({ value: m.folders.filter((c) => c.parentId === f.id).map((c) => folderJson(m, c)) });
    });
    graph.get('/users/:mb/mailFolders/:folder', (req, res) => {
      const m = mailboxOf(req, res);
      if (!m) return;
      const f = folderOf(m, String(req.params.folder));
      if (!f) return res.status(404).json({ error: { code: 'ErrorItemNotFound', message: 'not found' } });
      res.json(folderJson(m, f));
    });

    graph.get('/users/:mb/mailFolders/:folder/messages/delta', async (req, res) => {
      const m = mailboxOf(req, res);
      if (!m) return;
      const f = folderOf(m, String(req.params.folder));
      if (!f) return res.status(404).json({ error: { code: 'ErrorItemNotFound', message: 'not found' } });
      if (this.deltaDelayMs) await new Promise((r) => setTimeout(r, this.deltaDelayMs));
      const q = req.query as Record<string, string>;
      // State: which change sequence the caller has seen, the receivedDateTime filter, paging offset.
      let state: { gen: number; after: number; since: string | null; offset: number; upTo: number };
      if (q.$skiptoken || q.$deltatoken) {
        state = JSON.parse(Buffer.from(q.$skiptoken ?? q.$deltatoken!, 'base64url').toString());
        if (state.gen !== this.deltaGeneration) {
          return res.status(410).json({ error: { code: 'SyncStateNotFound', message: 'The sync state generation is invalid.' } });
        }
        if (q.$deltatoken) state = { ...state, offset: 0, upTo: this.seq };
      } else {
        const since = /receivedDateTime ge (\S+)/.exec(q.$filter ?? '')?.[1] ?? null;
        state = { gen: this.deltaGeneration, after: 0, since, offset: 0, upTo: this.seq };
      }
      const all = m.messages
        .filter((x) => x.folderId === f.id && x.changeSeq > state.after && x.changeSeq <= state.upTo)
        .filter((x) => !state.since || x.receivedDateTime >= state.since)
        .sort((a, b) => a.changeSeq - b.changeSeq);
      const pageSize = Number(/odata\.maxpagesize=(\d+)/.exec(req.get('prefer') ?? '')?.[1] ?? 50);
      const size = Math.min(this.pageSize, pageSize);
      const page = all.slice(state.offset, state.offset + size);
      const base = `${this.url}/v1.0/users/${encodeURIComponent(String(req.params.mb))}/mailFolders/${encodeURIComponent(f.id)}/messages/delta`;
      const enc = (s: object) => Buffer.from(JSON.stringify(s)).toString('base64url');
      const body: Record<string, unknown> = { value: page.map(toGraph) };
      if (state.offset + size < all.length) {
        body['@odata.nextLink'] = this.hijackNextLink ?? `${base}?$skiptoken=${enc({ ...state, offset: state.offset + size })}`;
        this.hijackNextLink = null;
      } else {
        body['@odata.deltaLink'] = `${base}?$deltatoken=${enc({ gen: state.gen, after: state.upTo, since: state.since, offset: 0, upTo: state.upTo })}`;
      }
      res.json(body);
    });

    const findMsg = (req: Request, res: Response) => {
      const m = mailboxOf(req, res);
      if (!m) return null;
      const msg = m.messages.find((x) => x.id === req.params.id);
      if (!msg) {
        res.status(404).json({ error: { code: 'ErrorItemNotFound', message: 'The specified object was not found in the store.' } });
        return null;
      }
      return msg;
    };
    graph.get('/users/:mb/messages/:id', (req, res) => {
      const msg = findMsg(req, res);
      if (!msg) return;
      const select = String(req.query.$select ?? '').split(',');
      const full: Record<string, unknown> = {
        ...toGraph(msg),
        internetMessageHeaders: msg.headers,
        body: msg.body,
        ...(msg.uniqueBody ? { uniqueBody: msg.uniqueBody } : {}),
        ccRecipients: msg.cc.map((address) => ({ emailAddress: { name: address, address } })),
      };
      const out: Record<string, unknown> = { id: msg.id };
      for (const f of select) if (f in full) out[f] = full[f];
      res.json(out);
    });
    graph.get('/users/:mb/messages/:id/attachments', (req, res) => {
      const msg = findMsg(req, res);
      if (!msg) return;
      if (String(req.query.$select ?? '').includes('contentBytes')) return res.status(400).json({ error: { code: 'BadRequest', message: 'no' } });
      res.json({
        value: msg.attachments.map((a) => ({
          '@odata.type': ODATA_TYPE[a.kind ?? 'file'], id: a.id, name: a.name, contentType: a.contentType,
          size: a.size ?? a.bytes.length, isInline: a.isInline,
        })),
      });
    });
    graph.get('/users/:mb/messages/:id/attachments/:aid', (req, res) => {
      const msg = findMsg(req, res);
      if (!msg) return;
      const a = msg.attachments.find((x) => x.id === req.params.aid);
      if (!a) return res.status(404).json({ error: { code: 'ErrorItemNotFound', message: 'not found' } });
      this.attachmentDownloads.push(a.id);
      const kind = a.kind ?? 'file';
      res.json({
        '@odata.type': ODATA_TYPE[kind], id: a.id, name: a.name, contentType: a.contentType, size: a.size ?? a.bytes.length,
        isInline: a.isInline, ...(kind === 'file' ? { contentBytes: a.bytes.toString('base64'), contentId: a.contentId ?? null } : {}),
      });
    });

    graph.post('/users/:mb/messages/:id/:action', (req, res) => {
      const action = String(req.params.action);
      if (!['reply', 'replyAll', 'forward'].includes(action)) return res.status(400).json({ error: { code: 'BadRequest', message: 'unknown action' } });
      const msg = findMsg(req, res);
      if (!msg) return;
      if (req.body?.comment !== undefined && req.body?.message?.body) {
        return res.status(400).json({ error: { code: 'ErrorInvalidRequest', message: 'comment and body are exclusive' } });
      }
      this.sent.push({ mailbox: String(req.params.mb).toLowerCase(), body: req.body, action: action as 'reply', messageId: msg.id });
      res.status(202).end();
    });

    graph.post('/users/:mb/sendMail', (req, res) => {
      const m = mailboxOf(req, res);
      if (!m) return;
      this.sent.push({ mailbox: String(req.params.mb).toLowerCase(), body: req.body });
      res.status(202).end();
    });

    // Test-only inspection endpoint (this server only ever runs in tests and local checks).
    app.get('/__test/sent', (_req, res) => {
      res.json(this.sent.map((x) => ({ mailbox: x.mailbox, action: x.action ?? 'sendMail', messageId: x.messageId ?? null, subject: x.body?.message?.subject, to: (x.body?.message?.toRecipients ?? []).map((r: any) => r.emailAddress.address), attachments: (x.body?.message?.attachments ?? []).length })));
    });

    app.use('/v1.0', graph);
    app.use((_req, res) => res.status(404).json({ error: { code: 'NotFound', message: 'no such route' } }));

    await new Promise<void>((resolve) => {
      this.server = app.listen(0, '127.0.0.1', () => resolve());
    });
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  addMailbox(address: string): void {
    this.mailboxes.set(address.toLowerCase(), {
      folders: [
        { id: 'AAMkInbox', displayName: 'Inbox', parentId: null },
        { id: 'AAMkSupport', displayName: 'Support', parentId: 'AAMkInbox' },
        { id: 'AAMkSent', displayName: 'Sent Items', parentId: null },
      ],
      messages: [],
    });
  }

  addMessage(mailbox: string, m: Partial<FakeMessage> & { subject: string }): FakeMessage {
    const box = this.mailboxes.get(mailbox.toLowerCase())!;
    const id = m.id ?? `AAMk-${randomBytes(6).toString('hex')}`;
    const msg: FakeMessage = {
      id,
      folderId: 'AAMkInbox',
      internetMessageId: `<${id}@mail.example.invalid>`,
      conversationId: `conv-${id}`,
      from: { name: 'Requester', address: 'requester@example.invalid' },
      to: [mailbox],
      receivedDateTime: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      importance: 'normal',
      categories: [],
      hasAttachments: false,
      isRead: false,
      // Real Exchange marks mail from inside the organisation; tests of outside mail override headers.
      headers: [{ name: 'Message-ID', value: `<${id}@mail.example.invalid>` }, { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' }],
      cc: [],
      body: { contentType: 'html', content: `<html><body><p>${m.subject}</p></body></html>` },
      uniqueBody: null,
      attachments: [],
      ...m,
      changeSeq: ++this.seq,
    };
    // Headers a test passes replace the defaults; keep the "internal mail" mark unless the test
    // states its own authentication result.
    if (m.headers && !m.headers.some((h) => /^(x-ms-exchange-organization-authas|authentication-results)$/i.test(h.name))) {
      msg.headers = [...m.headers, { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' }];
    }
    box.messages.push(msg);
    return msg;
  }

  /** A change Graph reports again in delta (e.g. someone read the mail in Outlook). */
  touch(mailbox: string, id: string, patch: Partial<FakeMessage>): void {
    const msg = this.mailboxes.get(mailbox.toLowerCase())!.messages.find((x) => x.id === id)!;
    Object.assign(msg, patch, { changeSeq: ++this.seq });
  }

  /** The user deleted the message in Outlook after it was synced. */
  deleteMessage(mailbox: string, id: string): void {
    const box = this.mailboxes.get(mailbox.toLowerCase())!;
    box.messages = box.messages.filter((x) => x.id !== id);
  }

  /** Every outstanding delta/skip token stops working (Graph answers 410 SyncStateNotFound). */
  expireSyncState(): void {
    this.deltaGeneration++;
  }

  revokeTokens(): void {
    this.issuedTokens.clear();
  }

  inject(match: (req: Request) => boolean, status: number, opts: { times?: number; body?: unknown; headers?: Record<string, string> } = {}): void {
    this.injections.push({ match, status, times: opts.times ?? 1, body: opts.body, headers: opts.headers });
  }

  clearInjections(): void {
    this.injections.length = 0;
  }
}

function toGraph(m: FakeMessage): Record<string, unknown> {
  return {
    id: m.id,
    internetMessageId: m.internetMessageId,
    conversationId: m.conversationId,
    subject: m.subject,
    from: m.from ? { emailAddress: m.from } : null,
    sender: m.from ? { emailAddress: m.from } : null,
    toRecipients: m.to.map((address) => ({ emailAddress: { name: address, address } })),
    ccRecipients: [],
    receivedDateTime: m.receivedDateTime,
    importance: m.importance,
    categories: m.categories,
    hasAttachments: m.hasAttachments,
    isRead: m.isRead,
  };
}
