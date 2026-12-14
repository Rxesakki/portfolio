import type { Pool, RowDataPacket } from 'mysql2/promise';

/**
 * Read-through cache over application_settings. Values are JSON. The cache is short-lived
 * so administrator changes apply within seconds without a restart.
 */
export class SettingsService {
  private cache = new Map<string, { value: unknown; at: number }>();

  constructor(private readonly pool: Pool, private readonly ttlMs = 15_000) {}

  async get<T>(key: string, fallback: T): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return (hit.value ?? fallback) as T;
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT setting_value AS v FROM application_settings WHERE setting_key = ?',
      [key],
    );
    const value = rows[0]?.v;
    this.cache.set(key, { value, at: Date.now() });
    return (value ?? fallback) as T;
  }

  async getNumber(key: string, fallback: number): Promise<number> {
    const v = await this.get<unknown>(key, fallback);
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  invalidate(key?: string): void {
    if (key) this.cache.delete(key);
    else this.cache.clear();
  }
}
