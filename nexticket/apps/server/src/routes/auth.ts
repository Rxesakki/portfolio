import type { Request } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { getDummyHash, hashPassword, needsRehash, passwordProblems, verifyPassword } from '../auth/passwords.js';
import { consumePasswordToken, issuePasswordToken, voidPasswordTokens } from '../auth/password-tokens.js';
import { credentialsOf, loadMailbox } from '../email/mailboxes.js';
import type { ClientMeta, SessionService } from '../auth/sessions.js';
import { hashToken } from '../auth/tokens.js';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { badRequest, HttpError } from '../lib/errors.js';
import { paginationSchema, paged } from '../lib/validation.js';
import { requireAuth, type SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';
import { findUser } from '../services/users.js';

const ClientTypeSchema = z.enum(['DESKTOP', 'WEB']).default('DESKTOP');
const LoginBody = z.object({
  identifier: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(256),
  clientType: ClientTypeSchema,
});
const RefreshBody = z.object({ refreshToken: z.string().min(20).max(200), clientType: ClientTypeSchema });
const LogoutBody = z.object({ refreshToken: z.string().min(20).max(200) });
const ChangePasswordBody = z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().max(256) });
const ResetBody = z.object({ token: z.string().min(20).max(200), newPassword: z.string().max(256) });
const ForgotBody = z.object({ identifier: z.string().trim().min(1).max(254) });

/**
 * One answer for every failed sign-in (unknown account, wrong password, locked, inactive), so
 * the response never reveals whether an account exists or a password was right.
 */
const INVALID_CREDENTIALS = () =>
  new HttpError(401, 'INVALID_CREDENTIALS', 'The username or password is incorrect, or the account is locked or not active. If you keep seeing this, contact your administrator.');

/**
 * The same account can be named many ways (case, spaces, accents under MySQL's
 * accent-insensitive collation). Rate limits use one spelling for all of them.
 */
export function normalizeIdentifier(s: string): string {
  return s.normalize('NFKD').replace(/\p{M}/gu, '').trim().toLowerCase();
}

function meta(req: Request, clientType: 'DESKTOP' | 'WEB'): ClientMeta {
  return { clientType, ip: req.ip, userAgent: req.get('user-agent') };
}

async function recordLogin(
  ctx: AppContext,
  req: Request,
  data: { userId: number | null; identifier: string; success: boolean; reason?: string; clientType: string },
) {
  await ctx.pool.query('INSERT INTO login_history SET ?', [
    {
      user_id: data.userId,
      login_identifier: data.identifier.slice(0, 254),
      success: data.success ? 1 : 0,
      failure_reason: data.reason ?? null,
      ip_address: req.ip?.slice(0, 45) ?? null,
      user_agent: req.get('user-agent')?.slice(0, 255) ?? null,
      client_type: data.clientType,
    },
  ]);
}

export async function meResponse(ctx: AppContext, req: Request) {
  const auth = requireAuth(req);
  const user = await findUser(ctx.pool, auth.userId);
  return { ...user, permissions: [...auth.permissions].sort() };
}

export function registerAuthRoutes(r: SecureRouter, ctx: AppContext, sessions: SessionService): void {
  const limit = (max: number, key: (req: Request) => string) =>
    rateLimit({
      windowMs: 60_000,
      limit: max,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      keyGenerator: (req) => `${req.path}|${key(req)}`,
      handler: (_req, res) => {
        res.status(429).json({ error: { code: 'RATE_LIMITED', message: 'Too many attempts, please wait a minute' } });
      },
    });
  const ip = (req: Request) => ipKeyGenerator(req.ip ?? '');
  // Sign-in: per client IP + account (one noisy user behind an office NAT doesn't block colleagues),
  // and an overall cap per IP so trying many accounts or spellings doesn't multiply the allowance.
  const loginPerAccount = limit(ctx.env.LOGIN_RATE_LIMIT_PER_MINUTE, (req) => `${ip(req)}|${normalizeIdentifier(String(req.body?.identifier ?? '')).slice(0, 254)}`);
  const loginPerIp = limit(ctx.env.LOGIN_RATE_LIMIT_PER_IP_PER_MINUTE, ip);
  // Token-based routes: per token, so everyone behind one IP isn't sharing a bucket.
  const perToken = (field: string) =>
    limit(ctx.env.LOGIN_RATE_LIMIT_PER_MINUTE, (req) => {
      const t = req.body?.[field];
      return typeof t === 'string' && t ? hashToken(t.slice(0, 200)) : `ip:${ip(req)}`;
    });
  const tokenRoutesPerIp = limit(ctx.env.LOGIN_RATE_LIMIT_PER_IP_PER_MINUTE * 10, ip);
  const perUser = limit(ctx.env.LOGIN_RATE_LIMIT_PER_MINUTE, (req) => `user:${req.auth?.userId ?? ip(req)}`);

  r.post('/login', 'public', loginPerIp, loginPerAccount, async (req, res) => {
    const body = LoginBody.parse(req.body);
    const ident = body.identifier.toLowerCase();
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, username, password_hash, status, locked_until FROM users
       WHERE (username = ? OR email = ?) AND deleted_at IS NULL LIMIT 1`,
      [ident, ident],
    );
    const u = rows[0];

    if (!u || !u.password_hash) {
      await verifyPassword(await getDummyHash(), body.password); // equalise timing
      await recordLogin(ctx, req, { userId: u ? Number(u.id) : null, identifier: ident, success: false, reason: u ? 'NO_PASSWORD' : 'UNKNOWN_USER', clientType: body.clientType });
      throw INVALID_CREDENTIALS();
    }
    const userId = Number(u.id);
    // Reserve this attempt before checking the password, in one statement, so a burst of
    // concurrent guesses can't all slip past the lock: the attempt that reaches the limit sets
    // the lock, and later ones find it set. An expired lock starts the count again.
    // (MySQL applies SET assignments left to right: locked_until sees the new count.)
    const max = await ctx.settings.getNumber('security.max_failed_logins', 5);
    const minutes = await ctx.settings.getNumber('security.lockout_minutes', 15);
    const [reserved] = await ctx.pool.query<ResultSetHeader>(
      `UPDATE users SET
         failed_login_count = IF(locked_until IS NOT NULL AND locked_until <= UTC_TIMESTAMP(3), 0, failed_login_count) + 1,
         locked_until = IF(failed_login_count >= ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MINUTE), IF(locked_until <= UTC_TIMESTAMP(3), NULL, locked_until))
       WHERE id = ? AND status <> 'LOCKED' AND (locked_until IS NULL OR locked_until <= UTC_TIMESTAMP(3))`,
      [max, minutes, userId],
    );
    if (reserved.affectedRows === 0) {
      await verifyPassword(await getDummyHash(), body.password); // same cost as a real attempt
      await recordLogin(ctx, req, { userId, identifier: ident, success: false, reason: 'LOCKED', clientType: body.clientType });
      throw INVALID_CREDENTIALS();
    }

    if (!(await verifyPassword(u.password_hash as string, body.password))) {
      const [after] = await ctx.pool.query<RowDataPacket[]>('SELECT locked_until FROM users WHERE id = ?', [userId]);
      const nowLocked = !!after[0]?.locked_until && (after[0].locked_until as Date).getTime() > Date.now();
      await recordLogin(ctx, req, { userId, identifier: ident, success: false, reason: nowLocked ? 'BAD_PASSWORD_LOCKED' : 'BAD_PASSWORD', clientType: body.clientType });
      if (nowLocked) {
        await writeAudit(ctx.pool, { actorUserId: null, action: 'auth.account_locked', entityType: 'user', entityId: userId, outcome: 'FAILURE', details: { minutes }, req }, ctx.logger);
      }
      throw INVALID_CREDENTIALS();
    }

    if (u.status !== 'ACTIVE') {
      await recordLogin(ctx, req, { userId, identifier: ident, success: false, reason: `STATUS_${u.status}`, clientType: body.clientType });
      throw INVALID_CREDENTIALS(); // the same answer as a wrong password: no password oracle
    }

    const newHash = needsRehash(u.password_hash as string) ? await hashPassword(body.password) : null;
    const session = await withTransaction(ctx.pool, async (conn) => {
      await conn.query(
        `UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = UTC_TIMESTAMP(3)
         ${newHash ? ', password_hash = ?' : ''} WHERE id = ?`,
        newHash ? [newHash, userId] : [userId],
      );
      return sessions.create(conn, userId, meta(req, body.clientType));
    });
    await recordLogin(ctx, req, { userId, identifier: ident, success: true, clientType: body.clientType });

    const accessToken = await ctx.tokens.signAccess(userId, session.familyId);
    const user = await findUser(ctx.pool, userId);
    res.json({
      accessToken,
      accessTokenExpiresIn: ctx.tokens.accessTtlSeconds,
      refreshToken: session.refreshToken,
      refreshTokenExpiresAt: session.expiresAt,
      user,
      mustChangePassword: user.mustChangePassword,
    });
  });

  r.post('/refresh', 'public', tokenRoutesPerIp, perToken('refreshToken'), async (req, res) => {
    const body = RefreshBody.parse(req.body);
    const result = await sessions.rotate(body.refreshToken, meta(req, body.clientType));
    if (!result.ok) {
      if (result.reason === 'REUSE_DETECTED') {
        await writeAudit(ctx.pool, { actorUserId: result.userId ?? null, action: 'auth.refresh_token_reuse', outcome: 'DENIED', entityType: 'user', entityId: result.userId, req }, ctx.logger);
        ctx.logger.warn({ userId: result.userId }, 'Refresh token reuse detected; session family revoked');
      }
      throw new HttpError(401, 'REFRESH_INVALID', 'Session expired or invalid, please sign in again');
    }
    res.json({
      accessToken: await ctx.tokens.signAccess(result.userId, result.session.familyId),
      accessTokenExpiresIn: ctx.tokens.accessTtlSeconds,
      refreshToken: result.session.refreshToken,
      refreshTokenExpiresAt: result.session.expiresAt,
    });
  });

  r.post('/logout', 'public', async (req, res) => {
    const body = LogoutBody.parse(req.body);
    const fam = await sessions.familyOf(body.refreshToken);
    if (fam) {
      await sessions.revokeFamily(ctx.pool, fam.familyId, 'LOGOUT');
      await writeAudit(ctx.pool, { actorUserId: fam.userId, action: 'auth.logout', req }, ctx.logger);
    }
    res.status(204).end(); // same answer whether or not the token was known
  });

  r.post('/logout-all', { user: true, allowPendingPasswordChange: true }, async (req, res) => {
    const auth = requireAuth(req);
    const n = await sessions.revokeAllForUser(ctx.pool, auth.userId, 'LOGOUT_ALL');
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'auth.logout_all', details: { sessions: n }, req }, ctx.logger);
    res.status(204).end();
  });

  r.get('/me', { user: true, allowPendingPasswordChange: true }, async (req, res) => {
    res.json(await meResponse(ctx, req));
  });

  r.get('/sessions', { user: true }, async (req, res) => {
    const auth = requireAuth(req);
    const items = await sessions.listActive(auth.userId);
    res.json({ items: items.map((s) => ({ ...s, current: s.familyId === auth.familyId })) });
  });

  r.get('/login-history', { user: true }, async (req, res) => {
    const auth = requireAuth(req);
    const { page, pageSize } = paginationSchema.parse(req.query);
    const [count] = await ctx.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM login_history WHERE user_id = ?', [auth.userId]);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, success, failure_reason AS failureReason, ip_address AS ipAddress, user_agent AS userAgent,
              client_type AS clientType, created_at AS createdAt
       FROM login_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [auth.userId, pageSize, (page - 1) * pageSize],
    );
    res.json(paged(rows, Number(count[0]!.n), page, pageSize));
  });

  r.post('/change-password', { user: true, allowPendingPasswordChange: true }, perUser, async (req, res) => {
    const auth = requireAuth(req);
    const body = ChangePasswordBody.parse(req.body);
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT password_hash FROM users WHERE id = ?', [auth.userId]);
    if (!rows[0]?.password_hash || !(await verifyPassword(rows[0].password_hash as string, body.currentPassword))) {
      await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'auth.change_password', outcome: 'FAILURE', req }, ctx.logger);
      throw new HttpError(400, 'CURRENT_PASSWORD_INCORRECT', 'Current password is incorrect');
    }
    if (body.newPassword === body.currentPassword) throw badRequest('New password must be different from the current one');
    const problems = passwordProblems(body.newPassword, auth);
    if (problems.length) throw badRequest('Password does not meet the policy', problems.map((p) => `Password ${p}`));
    const hash = await hashPassword(body.newPassword);
    await withTransaction(ctx.pool, async (conn) => {
      await conn.query(
        'UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = UTC_TIMESTAMP(3) WHERE id = ?',
        [hash, auth.userId],
      );
      // Other devices must sign in again; this session continues. Outstanding reset links die too.
      await sessions.revokeAllForUser(conn, auth.userId, 'PASSWORD_CHANGED', auth.familyId);
      await voidPasswordTokens(conn, auth.userId);
      await writeAudit(conn, { actorUserId: auth.userId, action: 'auth.change_password', req });
    });
    res.status(204).end();
  });

  /**
   * Self-service "forgot password". Always the same answer, sent before any email work, so
   * neither the reply nor its timing tells whether an account exists. For an active account
   * with a password, a reset link (24 h, single use, replaces older links) is emailed to the
   * account's own address. The token travels in the URL fragment, which browsers never send
   * to a server or proxy.
   */
  r.post('/forgot-password', 'public', loginPerIp, loginPerAccount, async (req, res) => {
    const { identifier } = ForgotBody.parse(req.body);
    res.status(202).json({ ok: true });
    void sendResetLink(identifier.toLowerCase(), req).catch((err) => ctx.logger.error({ err, source: 'auth' }, 'Could not send a password reset email'));
  });

  async function sendResetLink(ident: string, req: Request): Promise<void> {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, email, full_name FROM users
       WHERE (username = ? OR email = ?) AND deleted_at IS NULL AND status = 'ACTIVE' AND password_hash IS NOT NULL LIMIT 1`,
      [ident, ident],
    );
    const u = rows[0];
    if (!u) return;
    if (!ctx.env.APP_PUBLIC_URL) {
      ctx.logger.warn({ source: 'auth' }, 'Password reset requested, but APP_PUBLIC_URL is not set: no email sent');
      return;
    }
    // Sent from the monthly report sender, or else the first connected mailbox.
    const [mb] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT m.id FROM mailboxes m LEFT JOIN report_schedules s ON s.sender_mailbox_id = m.id
       WHERE m.provider = 'GRAPH' AND m.client_secret_enc IS NOT NULL ORDER BY s.id IS NULL, m.id LIMIT 1`,
    );
    if (!mb[0]) {
      ctx.logger.warn({ source: 'auth' }, 'Password reset requested, but no connected mailbox can send it');
      return;
    }
    const link = await withTransaction(ctx.pool, (conn) => issuePasswordToken(conn, Number(u.id), 'RESET', null));
    const mailbox = await loadMailbox(ctx.pool, Number(mb[0].id));
    await ctx.graph.sendMail(credentialsOf(mailbox, ctx.secrets), mailbox.email_address, {
      to: [String(u.email)],
      subject: 'Reset your NexTicket password',
      text: [
        `Hello ${u.full_name},`,
        '',
        'Someone asked to reset the password of your NexTicket account. To choose a new password, open this link within 24 hours:',
        '',
        `${ctx.env.APP_PUBLIC_URL}/reset-password#token=${link.token}`,
        '',
        'The link works once. If you did not ask for this, ignore this email: your password stays the same.',
        '',
        'IT Support',
      ].join('\n'),
    });
    await writeAudit(ctx.pool, { actorUserId: null, action: 'auth.password_reset_requested', entityType: 'user', entityId: Number(u.id), req }, ctx.logger);
  }

  // Completes a reset link (self-service or administrator-issued) or an invitation.
  r.post('/password-reset', 'public', tokenRoutesPerIp, perToken('token'), async (req, res) => {
    const body = ResetBody.parse(req.body);
    const done = await withTransaction(ctx.pool, async (conn) => {
      const tok = await consumePasswordToken(conn, body.token);
      if (!tok) return null;
      const [rows] = await conn.query<RowDataPacket[]>(
        'SELECT username, email, status, deleted_at FROM users WHERE id = ? FOR UPDATE',
        [tok.userId],
      );
      const u = rows[0];
      if (!u || u.deleted_at || u.status === 'INACTIVE') return null;
      const problems = passwordProblems(body.newPassword, { username: u.username, email: u.email });
      if (problems.length) throw badRequest('Password does not meet the policy', problems.map((p) => `Password ${p}`));
      await conn.query(
        `UPDATE users SET password_hash = ?, must_change_password = 0, password_changed_at = UTC_TIMESTAMP(3),
                failed_login_count = 0, locked_until = NULL,
                status = IF(status IN ('INVITED', 'LOCKED'), 'ACTIVE', status)
         WHERE id = ?`,
        [await hashPassword(body.newPassword), tok.userId],
      );
      await sessions.revokeAllForUser(conn, tok.userId, 'PASSWORD_RESET');
      await writeAudit(conn, { actorUserId: tok.userId, action: tok.purpose === 'INVITE' ? 'auth.invitation_accepted' : 'auth.password_reset', entityType: 'user', entityId: tok.userId, req });
      return true;
    });
    if (!done) throw new HttpError(400, 'RESET_TOKEN_INVALID', 'This link is invalid or has expired');
    res.status(204).end();
  });
}
