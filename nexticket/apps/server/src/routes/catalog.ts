import type { RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { CATEGORY_CODES, TICKET_STATUS_COLORS, TICKET_STATUS_TRANSITIONS, TICKET_STATUSES } from '@nexticket/shared';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { conflict, notFound } from '../lib/errors.js';
import { cleanString, requiredString } from '../lib/validation.js';
import { hasPermission, requireAuth, type SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';

const STATUS_LABELS: Record<(typeof TICKET_STATUSES)[number], string> = {
  OPEN: 'Open',
  IN_PROGRESS: 'In Progress',
  WAITING_FOR_RESPONSE: 'Waiting for Response',
  COMPLETED: 'Completed',
  REOPENED: 'Reopened',
};

const CategoryUpdate = z
  .object({
    name: requiredString(80),
    description: cleanString(255).nullable(),
    keywords: z.array(cleanString(60).pipe(z.string().min(1)).transform((k) => k.toLowerCase())).max(100),
    sortOrder: z.number().int().min(0).max(10_000),
    isActive: z.boolean(),
  })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'No changes supplied');

/** Ticket catalogue: statuses, priorities and categories (Module 04/05). */
export function registerCatalogRoutes(r: SecureRouter, ctx: AppContext): void {
  r.get('/statuses', { user: true }, (_req, res) => {
    res.json({
      items: TICKET_STATUSES.map((code) => ({
        code,
        name: STATUS_LABELS[code],
        color: TICKET_STATUS_COLORS[code],
        transitions: TICKET_STATUS_TRANSITIONS[code],
      })),
    });
  });

  r.get('/priorities', { user: true }, async (_req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      'SELECT code, name, level, color, is_default FROM ticket_priorities ORDER BY level',
    );
    res.json({ items: rows.map((p) => ({ code: p.code, name: p.name, level: Number(p.level), color: p.color, isDefault: !!p.is_default })) });
  });

  r.get('/categories', { user: true }, async (req, res) => {
    const auth = requireAuth(req);
    // Keyword rules and inactive categories are configuration, shown only to administrators.
    const admin = hasPermission(auth, 'settings.manage');
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT code, name, description, keywords, sort_order, is_active FROM ticket_categories
       ${admin ? '' : 'WHERE is_active = 1'} ORDER BY sort_order, id`,
    );
    res.json({
      items: rows.map((c) => ({
        code: c.code,
        name: c.name,
        description: c.description ?? null,
        ...(admin ? { keywords: c.keywords ?? [], sortOrder: Number(c.sort_order), isActive: !!c.is_active } : {}),
      })),
    });
  });

  r.patch('/categories/:code', { permission: 'settings.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const code = z.enum(CATEGORY_CODES).parse(String(req.params.code).toUpperCase());
    const body = CategoryUpdate.parse(req.body);
    const fallback = await ctx.settings.get<string>('tickets.default_category', 'OTHER');
    if (body.isActive === false && code === fallback) {
      throw conflict('The default category cannot be deactivated');
    }
    await withTransaction(ctx.pool, async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>('SELECT id, name, keywords, is_active FROM ticket_categories WHERE code = ? FOR UPDATE', [code]);
      if (!rows[0]) throw notFound('Category not found');
      const set: Record<string, unknown> = {};
      if (body.name !== undefined) set.name = body.name;
      if (body.description !== undefined) set.description = body.description || null;
      if (body.keywords !== undefined) set.keywords = JSON.stringify([...new Set(body.keywords)]);
      if (body.sortOrder !== undefined) set.sort_order = body.sortOrder;
      if (body.isActive !== undefined) set.is_active = body.isActive ? 1 : 0;
      await conn.query('UPDATE ticket_categories SET ? WHERE id = ?', [set, rows[0].id]);
      await writeAudit(conn, {
        actorUserId: auth.userId, action: 'category.updated', entityType: 'ticket_category', entityId: code,
        details: { fields: Object.keys(body), before: { name: rows[0].name, isActive: !!rows[0].is_active, keywords: rows[0].keywords } },
        req,
      });
    });
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      'SELECT code, name, description, keywords, sort_order, is_active FROM ticket_categories WHERE code = ?',
      [code],
    );
    const c = rows[0]!;
    res.json({ code: c.code, name: c.name, description: c.description ?? null, keywords: c.keywords ?? [], sortOrder: Number(c.sort_order), isActive: !!c.is_active });
  });
}
