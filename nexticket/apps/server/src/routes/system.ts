import type { RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { badRequest, notFound } from '../lib/errors.js';
import { likeContains, paged, paginationSchema, parseId } from '../lib/validation.js';
import { requireAuth, type SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';

const LEVELS = ['INFO', 'WARN', 'ERROR', 'FATAL'] as const;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD');

const LogQuery = paginationSchema.extend({
  level: z.enum(LEVELS).default('INFO'),
  source: z.string().max(50).optional(),
  q: z.string().trim().max(200).optional(),
  from: day.optional(),
  to: day.optional(),
}).strict();

const BackupSettingsBody = z.object({
  enabled: z.boolean(),
  dailyTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be HH:MM (24-hour)'),
  retentionDays: z.number().int().min(1).max(3650),
  includeAttachments: z.boolean(),
  keepMinimum: z.number().int().min(1).max(100),
}).strict();

/** System Health, application logs (Module 21) and backups (Module 20). */
export function registerSystemRoutes(r: SecureRouter, ctx: AppContext): void {
  r.get('/health', { permission: 'system_health.view' }, async (_req, res) => {
    res.json(await ctx.health());
  });

  r.get('/logs', { permission: 'system_health.view' }, async (req, res) => {
    const f = LogQuery.parse(req.query);
    const where = ['level IN (?)'];
    const params: unknown[] = [LEVELS.slice(LEVELS.indexOf(f.level))];
    if (f.source) { where.push('source = ?'); params.push(f.source); }
    if (f.q) { where.push('(message LIKE ? OR request_id = ?)'); params.push(likeContains(f.q), f.q); }
    // Dates are IST calendar days.
    if (f.from) { where.push("logged_at >= CONVERT_TZ(?, '+05:30', '+00:00')"); params.push(`${f.from} 00:00:00`); }
    if (f.to) { where.push("logged_at < CONVERT_TZ(?, '+05:30', '+00:00') + INTERVAL 1 DAY"); params.push(`${f.to} 00:00:00`); }
    const w = where.join(' AND ');
    const [count] = await ctx.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM system_logs WHERE ${w}`, params);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, logged_at, level, source, message, context, request_id FROM system_logs WHERE ${w}
       ORDER BY logged_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, f.pageSize, (f.page - 1) * f.pageSize],
    );
    const [sources] = await ctx.pool.query<RowDataPacket[]>('SELECT DISTINCT source FROM system_logs WHERE source IS NOT NULL ORDER BY source');
    res.json({
      ...paged(
        rows.map((l) => ({ id: Number(l.id), at: l.logged_at, level: l.level, source: l.source, message: l.message, context: l.context ?? null, requestId: l.request_id ?? null })),
        Number(count[0]!.n), f.page, f.pageSize,
      ),
      sources: sources.map((s) => String(s.source)),
    });
  });

  // --- Backups ----------------------------------------------------------------------------

  const view = (b: RowDataPacket) => ({
    id: Number(b.id),
    type: b.backup_type,
    status: b.status,
    includesAttachments: !!b.includes_attachments,
    fileName: b.file_name ?? null,
    sizeBytes: b.size_bytes == null ? null : Number(b.size_bytes),
    verification: b.verification_status,
    verifiedAt: b.verified_at ?? null,
    contents: b.contents ?? null,
    startedAt: b.started_at,
    finishedAt: b.finished_at ?? null,
    expiresAt: b.deleted_at ? null : b.expires_at ?? null,
    deletedAt: b.deleted_at ?? null,
    error: b.error_message ?? null,
    triggeredBy: b.triggered_by ? { id: Number(b.triggered_by), fullName: b.full_name } : null,
  });

  r.get('/backups', { permission: 'backups.manage' }, async (req, res) => {
    const p = paginationSchema.parse(req.query);
    const [count] = await ctx.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM backup_history');
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT b.*, u.full_name FROM backup_history b LEFT JOIN users u ON u.id = b.triggered_by
       ORDER BY b.started_at DESC, b.id DESC LIMIT ? OFFSET ?`,
      [p.pageSize, (p.page - 1) * p.pageSize],
    );
    const [db] = await ctx.pool.query<RowDataPacket[]>('SELECT DATABASE() AS db');
    res.json({
      settings: await ctx.backups.getSettings(),
      location: ctx.backups.backupDir,
      database: db[0]!.db,
      ...paged(rows.map(view), Number(count[0]!.n), p.page, p.pageSize),
    });
  });

  r.put('/backups/settings', { permission: 'backups.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = BackupSettingsBody.parse(req.body);
    const values: [string, unknown][] = [
      ['backups.enabled', b.enabled],
      ['backups.daily_time', b.dailyTime],
      ['backups.retention_days', b.retentionDays],
      ['backups.include_attachments', b.includeAttachments],
      ['backups.keep_minimum', b.keepMinimum],
    ];
    await withTransaction(ctx.pool, async (conn) => {
      for (const [key, value] of values) {
        await conn.query(
          `INSERT INTO application_settings (setting_key, setting_value, updated_by) VALUES (?, CAST(? AS JSON), ?)
           ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by)`,
          [key, JSON.stringify(value), auth.userId],
        );
      }
      // Retention applies to backups already taken as well.
      await conn.query('UPDATE backup_history SET expires_at = started_at + INTERVAL ? DAY WHERE deleted_at IS NULL', [b.retentionDays]);
      await writeAudit(conn, { actorUserId: auth.userId, action: 'backup.settings_updated', entityType: 'settings', details: b, req });
    });
    ctx.settings.invalidate();
    res.json(await ctx.backups.getSettings());
  });

  r.post('/backups', { permission: 'backups.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const b = z.object({ includeAttachments: z.boolean().optional() }).strict().parse(req.body ?? {});
    const started = await ctx.backups.begin({ type: 'MANUAL', userId: auth.userId, includeAttachments: b.includeAttachments });
    if (!started) throw badRequest('Could not start the backup');
    started.done.catch((err) => ctx.logger.error({ err, source: 'backup' }, 'Backup crashed'));
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'backup.started', entityType: 'backup', entityId: started.id, details: b, req }, ctx.logger);
    res.status(202).json({ id: started.id });
  });

  r.get('/backups/:id', { permission: 'backups.manage' }, async (req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      'SELECT b.*, u.full_name FROM backup_history b LEFT JOIN users u ON u.id = b.triggered_by WHERE b.id = ?',
      [parseId(req.params.id)],
    );
    if (!rows[0]) throw notFound('Backup not found');
    res.json(view(rows[0]));
  });

  r.post('/backups/:id/verify', { permission: 'backups.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const result = await ctx.backups.verify(id);
    await writeAudit(ctx.pool, {
      actorUserId: auth.userId, action: 'backup.verified', entityType: 'backup', entityId: id,
      outcome: result.valid ? 'SUCCESS' : 'FAILURE', details: { problems: result.problems }, req,
    }, ctx.logger);
    res.json({ valid: result.valid, problems: result.problems });
  });
}
