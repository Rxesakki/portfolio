import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';

export interface CategoryRule {
  code: string;
  keywords: readonly string[];
}

function normalise(s: string): string {
  return s.toLowerCase().normalize('NFKC').replace(/\s+/g, ' ');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Picks a category from ticket text. Rules are tried in order (sort_order) and the first
 * category with a keyword that appears as a whole word or phrase wins, so "vpn" matches
 * "VPN down" but not "vpnclient" and "crm" doesn't match "scrumboard".
 * Returns null when nothing matches; the caller applies the configured default.
 */
export function categorize(text: string, rules: readonly CategoryRule[]): string | null {
  const hay = normalise(text);
  if (!hay.trim()) return null;
  for (const rule of rules) {
    for (const raw of rule.keywords) {
      const kw = normalise(raw).trim();
      if (!kw) continue;
      const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(kw)}($|[^\\p{L}\\p{N}])`, 'u');
      if (re.test(hay)) return rule.code;
    }
  }
  return null;
}

/** Active categories with their keywords, in matching order. */
export async function loadCategoryRules(db: Pool | PoolConnection): Promise<CategoryRule[]> {
  const [rows] = await db.query<RowDataPacket[]>(
    'SELECT code, keywords FROM ticket_categories WHERE is_active = 1 ORDER BY sort_order, id',
  );
  return rows.map((r) => ({ code: r.code as string, keywords: Array.isArray(r.keywords) ? (r.keywords as string[]) : [] }));
}
