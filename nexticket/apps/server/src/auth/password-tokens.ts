import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { generateOpaqueToken, hashToken } from './tokens.js';

export type PasswordTokenPurpose = 'RESET' | 'INVITE';

export const TOKEN_TTL_HOURS: Record<PasswordTokenPurpose, number> = { RESET: 24, INVITE: 24 * 7 };

/** Issues a single-use token (only its hash is stored) and voids the user's earlier unused ones. */
/** Voids every unused reset or invitation link of a user (e.g. after they change their password). */
export async function voidPasswordTokens(conn: Pick<PoolConnection, 'query'>, userId: number): Promise<void> {
  await conn.query('UPDATE password_reset_tokens SET used_at = UTC_TIMESTAMP(3) WHERE user_id = ? AND used_at IS NULL', [userId]);
}

export async function issuePasswordToken(
  conn: PoolConnection,
  userId: number,
  purpose: PasswordTokenPurpose,
  createdBy: number | null,
): Promise<{ token: string; expiresAt: Date }> {
  await conn.query(
    'UPDATE password_reset_tokens SET used_at = UTC_TIMESTAMP(3) WHERE user_id = ? AND used_at IS NULL',
    [userId],
  );
  const token = generateOpaqueToken();
  const expiresAt = new Date(Date.now() + TOKEN_TTL_HOURS[purpose] * 3_600_000);
  await conn.query('INSERT INTO password_reset_tokens SET ?', [
    { user_id: userId, token_hash: hashToken(token), purpose, created_by: createdBy, expires_at: expiresAt },
  ]);
  return { token, expiresAt };
}

/** Locks and consumes a token. Returns the user id, or null if unknown, used or expired. */
export async function consumePasswordToken(
  conn: PoolConnection,
  token: string,
): Promise<{ userId: number; purpose: PasswordTokenPurpose } | null> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT id, user_id, purpose FROM password_reset_tokens
     WHERE token_hash = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP(3) FOR UPDATE`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  await conn.query('UPDATE password_reset_tokens SET used_at = UTC_TIMESTAMP(3) WHERE id = ?', [row.id]);
  return { userId: Number(row.user_id), purpose: row.purpose as PasswordTokenPurpose };
}
