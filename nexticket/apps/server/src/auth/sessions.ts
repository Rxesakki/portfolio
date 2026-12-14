import { randomUUID } from 'node:crypto';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { withTransaction } from '../db/pool.js';
import { generateOpaqueToken, hashToken } from './tokens.js';

export type ClientType = 'DESKTOP' | 'WEB';

export interface ClientMeta {
  clientType: ClientType;
  ip?: string;
  userAgent?: string;
}

export interface IssuedSession {
  refreshToken: string;
  familyId: string;
  expiresAt: Date;
}

/**
 * Refresh-token sessions with rotation and reuse detection.
 *
 * Each login starts a session *family*. Every refresh revokes the presented token (reason
 * ROTATED) and issues a new one in the same family. If a ROTATED token is ever presented
 * again it has been copied, so the whole family is revoked and the user must sign in again.
 * Access tokens carry the family id, so revoking a family also stops its access tokens.
 */
export class SessionService {
  constructor(private readonly pool: Pool, private readonly ttlDays: number, private readonly maxAgeDays = 30) {}

  /** Sliding expiry, capped at the family's absolute lifetime. */
  private expiry(familyStartedAt: Date, now = new Date()): Date {
    return new Date(Math.min(now.getTime() + this.ttlDays * 86_400_000, familyStartedAt.getTime() + this.maxAgeDays * 86_400_000));
  }

  async create(
    db: Pool | PoolConnection,
    userId: number,
    meta: ClientMeta,
    familyId: string = randomUUID(),
    familyStartedAt: Date = new Date(),
  ): Promise<IssuedSession & { sessionId: number }> {
    const refreshToken = generateOpaqueToken();
    const expiresAt = this.expiry(familyStartedAt);
    const [res] = await db.query<ResultSetHeader>('INSERT INTO user_sessions SET ?', [
      {
        user_id: userId,
        family_id: familyId,
        family_started_at: familyStartedAt,
        refresh_token_hash: hashToken(refreshToken),
        client_type: meta.clientType,
        ip_address: meta.ip?.slice(0, 45) ?? null,
        user_agent: meta.userAgent?.slice(0, 255) ?? null,
        expires_at: expiresAt,
      },
    ]);
    return { refreshToken, familyId, expiresAt, sessionId: res.insertId };
  }

  async rotate(
    refreshToken: string,
    meta: ClientMeta,
  ): Promise<
    | { ok: true; userId: number; session: IssuedSession }
    | { ok: false; reason: 'INVALID' | 'EXPIRED' | 'REUSE_DETECTED' | 'USER_INACTIVE'; userId?: number }
  > {
    const tokenHash = hashToken(refreshToken);
    return withTransaction(this.pool, async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT s.id, s.user_id, s.family_id, s.family_started_at, s.expires_at, s.revoked_at, s.revoked_reason,
                u.status, u.deleted_at
         FROM user_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.refresh_token_hash = ? FOR UPDATE`,
        [tokenHash],
      );
      const s = rows[0];
      if (!s) return { ok: false, reason: 'INVALID' } as const;
      const userId = Number(s.user_id);
      if (s.revoked_at) {
        if (s.revoked_reason === 'ROTATED') {
          await this.revokeFamily(conn, s.family_id as string, 'REUSE_DETECTED');
          return { ok: false, reason: 'REUSE_DETECTED', userId } as const;
        }
        return { ok: false, reason: 'INVALID', userId } as const;
      }
      if ((s.expires_at as Date).getTime() <= Date.now()) return { ok: false, reason: 'EXPIRED', userId } as const;
      const startedAt = s.family_started_at as Date;
      if (startedAt.getTime() + this.maxAgeDays * 86_400_000 <= Date.now()) {
        await this.revokeFamily(conn, s.family_id as string, 'MAX_AGE');
        return { ok: false, reason: 'EXPIRED', userId } as const;
      }
      if (s.status !== 'ACTIVE' || s.deleted_at) {
        await this.revokeFamily(conn, s.family_id as string, 'USER_INACTIVE');
        return { ok: false, reason: 'USER_INACTIVE', userId } as const;
      }
      const next = await this.create(conn, userId, meta, s.family_id as string, startedAt);
      await conn.query(
        `UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP(3), revoked_reason = 'ROTATED',
                replaced_by_id = ?, last_used_at = UTC_TIMESTAMP(3) WHERE id = ?`,
        [next.sessionId, s.id],
      );
      return { ok: true, userId, session: next } as const;
    });
  }

  /** Resolves the family a refresh token belongs to (only if still active), for logout. */
  async familyOf(refreshToken: string): Promise<{ familyId: string; userId: number } | null> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      'SELECT family_id, user_id FROM user_sessions WHERE refresh_token_hash = ?',
      [hashToken(refreshToken)],
    );
    return rows[0] ? { familyId: rows[0].family_id as string, userId: Number(rows[0].user_id) } : null;
  }

  async revokeFamily(db: Pool | PoolConnection, familyId: string, reason: string): Promise<number> {
    const [res] = await db.query<ResultSetHeader>(
      `UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP(3), revoked_reason = ?
       WHERE family_id = ? AND revoked_at IS NULL`,
      [reason, familyId],
    );
    return res.affectedRows;
  }

  async revokeAllForUser(db: Pool | PoolConnection, userId: number, reason: string, exceptFamilyId?: string): Promise<number> {
    const [res] = await db.query<ResultSetHeader>(
      `UPDATE user_sessions SET revoked_at = UTC_TIMESTAMP(3), revoked_reason = ?
       WHERE user_id = ? AND revoked_at IS NULL ${exceptFamilyId ? 'AND family_id <> ?' : ''}`,
      exceptFamilyId ? [reason, userId, exceptFamilyId] : [reason, userId],
    );
    return res.affectedRows;
  }

  async isFamilyActive(familyId: string, userId: number): Promise<boolean> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT 1 FROM user_sessions
       WHERE family_id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP(3) LIMIT 1`,
      [familyId, userId],
    );
    return rows.length > 0;
  }

  async listActive(userId: number): Promise<RowDataPacket[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT family_id AS familyId, client_type AS clientType, ip_address AS ipAddress,
              user_agent AS userAgent, created_at AS createdAt, expires_at AS expiresAt
       FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > UTC_TIMESTAMP(3)
       ORDER BY created_at DESC`,
      [userId],
    );
    return rows;
  }
}
