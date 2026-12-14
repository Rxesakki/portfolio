import { z } from 'zod';
import type { AppContext } from '../context.js';
import { requireAuth, type SecureRouter } from '../security/access.js';
import { analytics, dashboard, RANGE_PRESETS, resolveRange } from '../services/analytics.js';

/** A real calendar date, YYYY-MM-DD (also used by the analytics export). */
export const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d), 'is not a valid date');
const Query = z.object({ range: z.enum(RANGE_PRESETS).default('last30'), from: date.optional(), to: date.optional() }).strict();

/** Dashboard for every signed-in user (shape depends on permissions) and analytics for staff. */
export function registerAnalyticsRoutes(dash: SecureRouter, an: SecureRouter, ctx: AppContext): void {
  dash.get('/', { user: true }, async (req, res) => {
    res.json(await dashboard(ctx.pool, requireAuth(req)));
  });

  an.get('/', { anyPermission: ['analytics.view_all', 'analytics.view_engineering'] }, async (req, res) => {
    const q = Query.parse(req.query);
    res.json(await analytics(ctx.pool, requireAuth(req), resolveRange(q.range, { from: q.from, to: q.to })));
  });
}
