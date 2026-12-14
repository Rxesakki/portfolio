import { z } from 'zod';
import { badRequest } from './errors.js';

/** Trimmed string that strips ASCII control characters (keeps newlines/tabs only where allowed). */
export const cleanString = (max: number) =>
  z
    .string()
    .transform((s) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim())
    .pipe(z.string().max(max));

export const requiredString = (max: number) => cleanString(max).pipe(z.string().min(1, 'is required'));

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email('must be a valid email address'));

export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9._-]{2,63}$/, '3-64 characters: letters, digits, dot, dash, underscore');

export const idParam = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

/** Escapes LIKE wildcards so user input always matches literally (value is still a bound parameter). */
export function likeContains(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** Comma-separated list of enum values in a query string, e.g. ?status=OPEN,REOPENED. */
export function csvEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z
    .string()
    .transform((s) => [...new Set(s.split(',').map((v) => v.trim().toUpperCase()).filter(Boolean))])
    .pipe(z.array(z.enum(values)).min(1).max(values.length));
}

/** Calendar date (YYYY-MM-DD) in the display timezone (IST, UTC+05:30, no DST) to the UTC instant it starts. */
export const istDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be YYYY-MM-DD')
  .transform((d, ctx) => {
    const at = new Date(`${d}T00:00:00+05:30`);
    // Round-trip check rejects dates like 2026-02-31 that Date would silently roll over.
    const back = Number.isNaN(at.getTime())
      ? ''
      : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
    if (back !== d) {
      ctx.addIssue({ code: 'custom', message: 'is not a valid date' });
      return z.NEVER;
    }
    return at;
  });

export function parseId(value: unknown): number {
  const r = idParam.safeParse(value);
  if (!r.success) throw badRequest('Invalid id');
  return r.data;
}

export function paged<T>(items: T[], total: number, page: number, pageSize: number) {
  return { items, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}
