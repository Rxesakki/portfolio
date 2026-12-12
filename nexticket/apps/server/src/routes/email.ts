import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { evaluateFilters, FILTER_RULE_TYPES, regexProblem, type FilterRule, type FilterRuleType } from '../email/filters.js';
import { CLIENT_ID_PATTERN, GraphError, TENANT_ID_PATTERN } from '../email/graph-client.js';
import { CLIENT_SECRET_PURPOSE, credentialsOf, healthView, loadMailbox, mailboxView, ownAddresses } from '../email/mailboxes.js';
import type { EmailSyncService } from '../email/sync.js';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors.js';
import { cleanString, emailSchema, idParam, likeContains, paged, paginationSchema, parseId, requiredString } from '../lib/validation.js';
import { requireAuth, type SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';

/** Graph failures surface as 502 with the client-safe message (never tokens or raw responses). */
function graphHttp(err: unknown): never {
  if (err instanceof GraphError) throw new HttpError(502, 'MAILBOX_ERROR', err.message, { kind: err.kind });
  throw err;
}

const folderIdSchema = z.string().trim().regex(/^[A-Za-z0-9+/=_-]{1,255}$/, 'is not a valid folder id');

const MailboxFields = {
  displayName: requiredString(120),
  emailAddress: emailSchema,
  tenantId: z.string().trim().toLowerCase().regex(TENANT_ID_PATTERN, 'must be the directory (tenant) id or a verified domain'),
  clientId: z.string().trim().toLowerCase().regex(CLIENT_ID_PATTERN, 'must be the application (client) id'),
  clientSecret: z.string().trim().min(1).max(1024),
  folderId: folderIdSchema.nullable(),
  folderName: requiredString(120),
  onlyUnread: z.boolean(),
  syncEnabled: z.boolean(),
  syncIntervalSeconds: z.number().int().min(30).max(86_400),
  syncLookbackDays: z.number().int().min(1).max(90),
  isReportSender: z.boolean(),
};

const CreateMailbox = z
  .object({
    ...MailboxFields,
    folderId: MailboxFields.folderId.default(null),
    folderName: MailboxFields.folderName.default('Inbox'),
    onlyUnread: MailboxFields.onlyUnread.default(false),
    syncEnabled: MailboxFields.syncEnabled.default(false),
    syncIntervalSeconds: MailboxFields.syncIntervalSeconds.default(120),
    syncLookbackDays: MailboxFields.syncLookbackDays.default(7),
    isReportSender: MailboxFields.isReportSender.default(false),
  })
  .strict();

const UpdateMailbox = z
  .object(MailboxFields)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'No changes supplied');

const COLUMN: Record<keyof typeof MailboxFields, string> = {
  displayName: 'display_name',
  emailAddress: 'email_address',
  tenantId: 'tenant_id',
  clientId: 'client_id',
  clientSecret: 'client_secret_enc',
  folderId: 'folder_id',
  folderName: 'folder_name',
  onlyUnread: 'only_unread',
  syncEnabled: 'sync_enabled',
  syncIntervalSeconds: 'sync_interval_seconds',
  syncLookbackDays: 'sync_lookback_days',
  isReportSender: 'is_report_sender',
};

/** Changing any of these points the sync at different mail, so the delta position restarts. */
const RESETS_DELTA = new Set(['emailAddress', 'tenantId', 'clientId', 'folderId']);
/** Changing any of these changes how we sign in, so health is unknown until the next sync. */
const RESETS_HEALTH = new Set(['emailAddress', 'tenantId', 'clientId', 'clientSecret', 'folderId']);

function duplicateMailbox(err: unknown): never {
  if ((err as { code?: string }).code === 'ER_DUP_ENTRY') throw conflict('A mailbox with this email address already exists');
  throw err;
}

export function registerMailboxRoutes(r: SecureRouter, ctx: AppContext, sync: EmailSyncService): void {
  r.get('/', { permission: 'mailboxes.manage' }, async (_req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT * FROM mailboxes ORDER BY display_name, id');
    res.json({ items: rows.map((m) => mailboxView(m as never)) });
  });

  r.get('/:id', { permission: 'mailboxes.manage' }, async (req, res) => {
    res.json(mailboxView(await loadMailbox(ctx.pool, parseId(req.params.id))));
  });

  r.post('/', { permission: 'mailboxes.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = CreateMailbox.parse(req.body);
    const id = await withTransaction(ctx.pool, async (conn) => {
      if (b.isReportSender) await conn.query('UPDATE mailboxes SET is_report_sender = 0');
      let ins: ResultSetHeader;
      try {
        [ins] = await conn.query<ResultSetHeader>('INSERT INTO mailboxes SET ?', [
          {
            display_name: b.displayName,
            email_address: b.emailAddress,
            provider: 'GRAPH',
            auth_type: 'APP_ONLY',
            tenant_id: b.tenantId,
            client_id: b.clientId,
            client_secret_enc: ctx.secrets.encrypt(b.clientSecret, CLIENT_SECRET_PURPOSE),
            folder_id: b.folderId,
            folder_name: b.folderName,
            only_unread: b.onlyUnread ? 1 : 0,
            sync_enabled: b.syncEnabled ? 1 : 0,
            sync_interval_seconds: b.syncIntervalSeconds,
            sync_lookback_days: b.syncLookbackDays,
            is_report_sender: b.isReportSender ? 1 : 0,
            created_by: auth.userId,
          },
        ]);
      } catch (err) {
        duplicateMailbox(err);
      }
      await writeAudit(conn, {
        actorUserId: auth.userId, action: 'mailbox.created', entityType: 'mailbox', entityId: ins.insertId,
        details: { emailAddress: b.emailAddress, tenantId: b.tenantId, clientId: b.clientId, syncEnabled: b.syncEnabled }, req,
      });
      return ins.insertId;
    });
    res.status(201).json(mailboxView(await loadMailbox(ctx.pool, id)));
  });

  r.patch('/:id', { permission: 'mailboxes.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const b = UpdateMailbox.parse(req.body);
    const before = await withTransaction(ctx.pool, async (conn) => {
      const m = await loadMailbox(conn, id, true);
      const set: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(b) as [keyof typeof MailboxFields, unknown][]) {
        if (key === 'clientSecret') set[COLUMN[key]] = ctx.secrets.encrypt(value as string, CLIENT_SECRET_PURPOSE);
        else if (typeof value === 'boolean') set[COLUMN[key]] = value ? 1 : 0;
        else set[COLUMN[key]] = value;
      }
      const keys = Object.keys(b);
      if (keys.some((k) => RESETS_DELTA.has(k))) set.delta_token = null;
      if (keys.some((k) => RESETS_HEALTH.has(k))) Object.assign(set, { health_status: 'UNKNOWN', consecutive_failures: 0, last_error: null });
      if (b.folderId !== undefined && b.folderName === undefined) {
        if (b.folderId !== null) throw badRequest('folderName is required when choosing a folder');
        set.folder_name = 'Inbox';
      }
      if (b.isReportSender) await conn.query('UPDATE mailboxes SET is_report_sender = 0 WHERE id <> ?', [id]);
      try {
        await conn.query('UPDATE mailboxes SET ? WHERE id = ?', [set, id]);
      } catch (err) {
        duplicateMailbox(err);
      }
      await writeAudit(conn, {
        actorUserId: auth.userId, action: 'mailbox.updated', entityType: 'mailbox', entityId: id,
        details: { fields: keys, credentialRotated: b.clientSecret !== undefined }, req,
      });
      return m;
    });
    if (before.tenant_id && before.client_id) ctx.graph.forget({ tenantId: before.tenant_id, clientId: before.client_id });
    res.json(mailboxView(await loadMailbox(ctx.pool, id)));
  });

  r.delete('/:id', { permission: 'mailboxes.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    await withTransaction(ctx.pool, async (conn) => {
      const m = await loadMailbox(conn, id, true);
      // The email ledger is what prevents duplicate tickets; deleting it would let old mail
      // be imported again. Mailboxes that have synced are disabled instead.
      const [used] = await conn.query<RowDataPacket[]>(
        'SELECT (SELECT COUNT(*) FROM inbound_emails WHERE mailbox_id = ?) + (SELECT COUNT(*) FROM tickets WHERE mailbox_id = ?) AS n',
        [id, id],
      );
      if (Number(used[0]!.n) > 0) throw conflict('This mailbox has synced email; disable sync instead of deleting it');
      await conn.query('DELETE FROM mailboxes WHERE id = ?', [id]);
      await writeAudit(conn, { actorUserId: auth.userId, action: 'mailbox.deleted', entityType: 'mailbox', entityId: id, details: { emailAddress: m.email_address }, req });
    });
    res.status(204).end();
  });

  /** Signs in and reads the configured folder. Diagnostic only: health changes come from syncs. */
  r.post('/:id/test', { permission: 'mailboxes.manage' }, async (req, res) => {
    const m = await loadMailbox(ctx.pool, parseId(req.params.id));
    const creds = credentialsOf(m, ctx.secrets);
    try {
      const folder = await ctx.graph.getFolder(creds, m.email_address, m.folder_id);
      res.json({ ok: true, folder });
    } catch (err) {
      if (!(err instanceof GraphError)) throw err;
      res.json({ ok: false, error: { kind: err.kind, message: err.message } });
    }
  });

  r.get('/:id/folders', { permission: 'mailboxes.manage' }, async (req, res) => {
    const m = await loadMailbox(ctx.pool, parseId(req.params.id));
    const { parentId } = z.object({ parentId: folderIdSchema.optional() }).parse(req.query);
    try {
      res.json({ items: await ctx.graph.listFolders(credentialsOf(m, ctx.secrets), m.email_address, parentId) });
    } catch (err) {
      graphHttp(err);
    }
  });

  r.post('/:id/test-send', { permission: 'mailboxes.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const m = await loadMailbox(ctx.pool, parseId(req.params.id));
    const { to } = z.object({ to: emailSchema }).strict().parse(req.body);
    try {
      await ctx.graph.sendMail(credentialsOf(m, ctx.secrets), m.email_address, {
        to: [to],
        subject: 'NexTicket test message',
        text: `This is a test message from NexTicket, sent from ${m.email_address} to confirm outbound mail works.`,
      });
    } catch (err) {
      await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'mailbox.test_send', outcome: 'FAILURE', entityType: 'mailbox', entityId: m.id, details: { to }, req }, ctx.logger);
      graphHttp(err);
    }
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'mailbox.test_send', entityType: 'mailbox', entityId: m.id, details: { to }, req }, ctx.logger);
    res.status(202).json({ sent: true });
  });

  r.post('/:id/sync', { permission: 'email_sync.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const m = await loadMailbox(ctx.pool, id);
    credentialsOf(m, ctx.secrets); // fail fast (409) if not configured
    const { logId, done } = await sync.start(id, 'MANUAL', auth.userId);
    done.catch((err) => ctx.logger.error({ err, mailboxId: id }, 'Manual sync crashed'));
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'email_sync.triggered', entityType: 'mailbox', entityId: id, details: { syncLogId: logId }, req }, ctx.logger);
    res.status(202).json({ syncLogId: logId });
  });
}

// ---------------------------------------------------------------------------------------------
// Sync status, logs and the inbound email ledger (email_sync.view)
// ---------------------------------------------------------------------------------------------

const LogQuery = paginationSchema.extend({
  mailboxId: idParam.optional(),
  status: z.enum(['RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED']).optional(),
});

const InboundQuery = paginationSchema.extend({
  mailboxId: idParam.optional(),
  status: z.enum(['PENDING', 'TICKET_CREATED', 'APPENDED_TO_TICKET', 'FILTERED', 'DUPLICATE', 'FAILED']).optional(),
  q: cleanString(200).optional(),
});

function logView(l: RowDataPacket) {
  return {
    id: Number(l.id),
    mailbox: { id: Number(l.mailbox_id), displayName: l.display_name },
    trigger: l.trigger_type,
    triggeredBy: l.triggered_by ? { id: Number(l.triggered_by), fullName: l.triggered_by_name } : null,
    status: l.status,
    startedAt: l.started_at,
    finishedAt: l.finished_at ?? null,
    emailsFetched: Number(l.emails_fetched),
    ticketsCreated: Number(l.tickets_created),
    messagesAppended: Number(l.messages_appended),
    emailsFiltered: Number(l.emails_filtered),
    duplicatesSkipped: Number(l.duplicates_skipped),
    errorsCount: Number(l.errors_count),
    errorMessage: l.error_message ?? null,
  };
}

const LOG_SELECT = `SELECT l.*, m.display_name, u.full_name AS triggered_by_name
  FROM email_sync_logs l JOIN mailboxes m ON m.id = l.mailbox_id LEFT JOIN users u ON u.id = l.triggered_by`;

export function registerEmailSyncRoutes(r: SecureRouter, ctx: AppContext): void {
  r.get('/status', { permission: 'email_sync.view' }, async (_req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT m.*, (SELECT COUNT(*) FROM inbound_emails e WHERE e.mailbox_id = m.id AND e.processing_status = 'PENDING') AS pending
       FROM mailboxes m ORDER BY m.display_name, m.id`,
    );
    res.json({
      items: rows.map((m) => ({
        id: Number(m.id),
        displayName: m.display_name,
        emailAddress: m.email_address,
        syncEnabled: !!m.sync_enabled,
        syncIntervalSeconds: Number(m.sync_interval_seconds),
        pendingEmails: Number(m.pending),
        health: healthView(m as never),
      })),
    });
  });

  r.get('/logs', { permission: 'email_sync.view' }, async (req, res) => {
    const q = LogQuery.parse(req.query);
    const where: string[] = ['1=1'];
    const params: unknown[] = [];
    if (q.mailboxId) { where.push('l.mailbox_id = ?'); params.push(q.mailboxId); }
    if (q.status) { where.push('l.status = ?'); params.push(q.status); }
    const [count] = await ctx.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM email_sync_logs l WHERE ${where.join(' AND ')}`, params);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `${LOG_SELECT} WHERE ${where.join(' AND ')} ORDER BY l.started_at DESC, l.id DESC LIMIT ? OFFSET ?`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
    );
    res.json(paged(rows.map(logView), Number(count[0]!.n), q.page, q.pageSize));
  });

  r.get('/logs/:id', { permission: 'email_sync.view' }, async (req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(`${LOG_SELECT} WHERE l.id = ?`, [parseId(req.params.id)]);
    if (!rows[0]) throw notFound('Sync log not found');
    res.json(logView(rows[0]));
  });

  /** An administrator overrides the filter: the email becomes a ticket on the next sync. */
  r.post('/inbound/:id/release', { permission: 'email_sync.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT processing_status, filter_reason, subject FROM inbound_emails WHERE id = ?', [id]);
    if (!rows[0]) throw notFound('Email not found');
    if (rows[0].processing_status !== 'FILTERED') throw conflict('Only filtered emails can be released');
    await ctx.pool.query(
      "UPDATE inbound_emails SET processing_status = 'PENDING', filter_reason = NULL, processed_at = NULL WHERE id = ? AND processing_status = 'FILTERED'",
      [id],
    );
    await writeAudit(ctx.pool, {
      actorUserId: auth.userId, action: 'inbound_email.released', entityType: 'inbound_email', entityId: id,
      details: { previousReason: rows[0].filter_reason, subject: rows[0].subject }, req,
    }, ctx.logger);
    res.json({ id, status: 'PENDING' });
  });

  /** Gives a FAILED email a fresh set of attempts on the next sync. */
  r.post('/inbound/:id/retry', { permission: 'email_sync.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT processing_status, last_error FROM inbound_emails WHERE id = ?', [id]);
    if (!rows[0]) throw notFound('Email not found');
    if (rows[0].processing_status !== 'FAILED') throw conflict('Only failed emails can be retried');
    await ctx.pool.query("UPDATE inbound_emails SET attempts = 0 WHERE id = ? AND processing_status = 'FAILED'", [id]);
    await writeAudit(ctx.pool, {
      actorUserId: auth.userId, action: 'inbound_email.retried', entityType: 'inbound_email', entityId: id,
      details: { lastError: rows[0].last_error }, req,
    }, ctx.logger);
    res.json({ id, status: 'FAILED', attempts: 0 });
  });

  r.get('/inbound', { permission: 'email_sync.view' }, async (req, res) => {
    const q = InboundQuery.parse(req.query);
    const where: string[] = ['1=1'];
    const params: unknown[] = [];
    if (q.mailboxId) { where.push('e.mailbox_id = ?'); params.push(q.mailboxId); }
    if (q.status) { where.push('e.processing_status = ?'); params.push(q.status); }
    if (q.q) {
      const like = likeContains(q.q);
      where.push('(e.subject LIKE ? OR e.sender_email LIKE ? OR e.sender_name LIKE ?)');
      params.push(like, like, like);
    }
    const clause = where.join(' AND ');
    const [count] = await ctx.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM inbound_emails e WHERE ${clause}`, params);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT e.id, e.mailbox_id, e.internet_message_id, e.conversation_id, e.sender_name, e.sender_email, e.subject,
              e.received_at, e.importance, e.categories, e.has_attachments, e.is_read, e.processing_status,
              e.filter_reason, e.ticket_id, e.attempts, e.last_error, e.first_seen_at, e.processed_at
       FROM inbound_emails e WHERE ${clause} ORDER BY e.received_at DESC, e.id DESC LIMIT ? OFFSET ?`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
    );
    res.json(
      paged(
        rows.map((e) => ({
          id: Number(e.id),
          mailboxId: Number(e.mailbox_id),
          internetMessageId: e.internet_message_id ?? null,
          conversationId: e.conversation_id ?? null,
          from: { name: e.sender_name ?? null, email: e.sender_email ?? null },
          subject: e.subject ?? null,
          receivedAt: e.received_at,
          importance: e.importance,
          categories: e.categories ?? [],
          hasAttachments: !!e.has_attachments,
          isRead: !!e.is_read,
          status: e.processing_status,
          filterReason: e.filter_reason ?? null,
          ticketId: e.ticket_id ? Number(e.ticket_id) : null,
          attempts: Number(e.attempts),
          lastError: e.last_error ?? null,
          firstSeenAt: e.first_seen_at,
          processedAt: e.processed_at ?? null,
        })),
        Number(count[0]!.n),
        q.page,
        q.pageSize,
      ),
    );
  });
}

// ---------------------------------------------------------------------------------------------
// Filter rules (email_filters.manage)
// ---------------------------------------------------------------------------------------------

const DOMAIN = /^@?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const HEADER = /^[A-Za-z0-9-]{1,100}$/;

export function patternProblem(type: FilterRuleType, pattern: string): string | null {
  switch (type) {
    case 'SENDER_EMAIL':
      return emailSchema.safeParse(pattern).success ? null : 'must be an email address';
    case 'SENDER_DOMAIN':
      return DOMAIN.test(pattern) ? null : 'must be a domain such as example.com';
    case 'HEADER_PRESENT':
      return HEADER.test(pattern) ? null : 'must be a header name such as List-Unsubscribe';
    case 'SUBJECT_REGEX': {
      const p = regexProblem(pattern);
      return p ? `regular expression ${p}` : null;
    }
    default:
      return null;
  }
}

const RuleFields = {
  mailboxId: idParam.nullable(),
  ruleType: z.enum(FILTER_RULE_TYPES),
  pattern: requiredString(255),
  action: z.enum(['EXCLUDE', 'INCLUDE']),
  description: cleanString(255).nullable(),
  isActive: z.boolean(),
};
const CreateRule = z.object({
  ...RuleFields,
  mailboxId: RuleFields.mailboxId.default(null),
  action: RuleFields.action.default('EXCLUDE'),
  description: RuleFields.description.default(null),
  isActive: RuleFields.isActive.default(true),
}).strict();
const UpdateRule = z.object(RuleFields).partial().strict().refine((b) => Object.keys(b).length > 0, 'No changes supplied');

const TestRules = z.object({
  mailboxId: idParam.optional(),
  from: z.string().trim().toLowerCase().max(254),
  subject: z.string().max(998).default(''),
  headers: z.record(z.string().max(100), z.string().max(2000)).default({}),
}).strict();

function ruleView(r: RowDataPacket) {
  return {
    id: Number(r.id),
    mailboxId: r.mailbox_id == null ? null : Number(r.mailbox_id),
    ruleType: r.rule_type,
    pattern: r.pattern,
    action: r.action,
    description: r.description ?? null,
    isActive: !!r.is_active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function ruleDbError(err: unknown): never {
  const code = (err as { code?: string }).code;
  if (code === 'ER_DUP_ENTRY') throw conflict('An identical rule already exists');
  if (code === 'ER_NO_REFERENCED_ROW_2') throw badRequest('Mailbox does not exist');
  throw err;
}

export function registerEmailFilterRoutes(r: SecureRouter, ctx: AppContext): void {
  r.get('/', { permission: 'email_filters.manage' }, async (_req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT * FROM email_filter_rules ORDER BY mailbox_id IS NOT NULL, mailbox_id, action, id');
    res.json({ items: rows.map(ruleView) });
  });

  r.post('/', { permission: 'email_filters.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = CreateRule.parse(req.body);
    const problem = patternProblem(b.ruleType, b.pattern);
    if (problem) throw badRequest(`Pattern ${problem}`);
    let id: number;
    try {
      const [ins] = await ctx.pool.query<ResultSetHeader>('INSERT INTO email_filter_rules SET ?', [
        {
          mailbox_id: b.mailboxId, rule_type: b.ruleType, pattern: b.pattern, action: b.action,
          description: b.description || null, is_active: b.isActive ? 1 : 0, created_by: auth.userId,
        },
      ]);
      id = ins.insertId;
    } catch (err) {
      ruleDbError(err);
    }
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'email_filter.created', entityType: 'email_filter_rule', entityId: id, details: b, req }, ctx.logger);
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT * FROM email_filter_rules WHERE id = ?', [id]);
    res.status(201).json(ruleView(rows[0]!));
  });

  r.patch('/:id', { permission: 'email_filters.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const b = UpdateRule.parse(req.body);
    await withTransaction(ctx.pool, async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>('SELECT * FROM email_filter_rules WHERE id = ? FOR UPDATE', [id]);
      const cur = rows[0];
      if (!cur) throw notFound('Filter rule not found');
      const type = (b.ruleType ?? cur.rule_type) as FilterRuleType;
      const problem = patternProblem(type, b.pattern ?? cur.pattern);
      if (problem) throw badRequest(`Pattern ${problem}`);
      const set: Record<string, unknown> = {};
      if (b.mailboxId !== undefined) set.mailbox_id = b.mailboxId;
      if (b.ruleType !== undefined) set.rule_type = b.ruleType;
      if (b.pattern !== undefined) set.pattern = b.pattern;
      if (b.action !== undefined) set.action = b.action;
      if (b.description !== undefined) set.description = b.description || null;
      if (b.isActive !== undefined) set.is_active = b.isActive ? 1 : 0;
      try {
        await conn.query('UPDATE email_filter_rules SET ? WHERE id = ?', [set, id]);
      } catch (err) {
        ruleDbError(err);
      }
      await writeAudit(conn, {
        actorUserId: auth.userId, action: 'email_filter.updated', entityType: 'email_filter_rule', entityId: id,
        details: { changes: b, before: { ruleType: cur.rule_type, pattern: cur.pattern, action: cur.action, isActive: !!cur.is_active } }, req,
      });
    });
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT * FROM email_filter_rules WHERE id = ?', [id]);
    res.json(ruleView(rows[0]!));
  });

  r.delete('/:id', { permission: 'email_filters.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT * FROM email_filter_rules WHERE id = ?', [id]);
    if (!rows[0]) throw notFound('Filter rule not found');
    await ctx.pool.query('DELETE FROM email_filter_rules WHERE id = ?', [id]);
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'email_filter.deleted', entityType: 'email_filter_rule', entityId: id, details: ruleView(rows[0]), req }, ctx.logger);
    res.status(204).end();
  });

  /** Dry run: what would the active rules do with this email? */
  r.post('/test', { permission: 'email_filters.manage' }, async (req, res) => {
    const b = TestRules.parse(req.body);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, rule_type, pattern, action, description FROM email_filter_rules
       WHERE is_active = 1 AND (mailbox_id IS NULL OR mailbox_id = ?) ORDER BY id`,
      [b.mailboxId ?? 0],
    );
    const rules: FilterRule[] = rows.map((x) => ({ id: Number(x.id), ruleType: x.rule_type, pattern: x.pattern, action: x.action, description: x.description ?? null }));
    const headers = new Map(Object.entries(b.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const verdict = evaluateFilters({ senderEmail: b.from || null, subject: b.subject, headers }, rules, await ownAddresses(ctx.pool));
    res.json({ createsTicket: verdict.accept, reason: verdict.reason, ruleId: verdict.ruleId });
  });
}
