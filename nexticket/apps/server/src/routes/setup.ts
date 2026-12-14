import type { RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { hashPassword, passwordProblems } from '../auth/passwords.js';
import { constantTimeEquals } from '../auth/tokens.js';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { badRequest, HttpError, notFound } from '../lib/errors.js';
import { emailSchema, requiredString, usernameSchema } from '../lib/validation.js';
import type { SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';
import { setUserRole, translateUserDuplicate } from '../services/users.js';

const SetupBody = z.object({
  setupToken: z.string().max(512).optional(),
  fullName: requiredString(150),
  email: emailSchema,
  username: usernameSchema,
  password: z.string().max(256),
});

async function setupCompleted(ctx: AppContext): Promise<boolean> {
  const [rows] = await ctx.pool.query<RowDataPacket[]>(
    "SELECT setting_value AS v FROM application_settings WHERE setting_key = 'system.setup_completed'",
  );
  return rows[0]?.v === true;
}

/**
 * First-time setup: creates the initial, protected Super Admin exactly once. After that the
 * endpoint answers 404 as if it didn't exist. Always guarded by NEXTICKET_SETUP_TOKEN
 * (mandatory in production) and serialised with a row lock so two racing requests can't both win.
 */
export function registerSetupRoutes(r: SecureRouter, ctx: AppContext): void {
  r.get('/status', 'public', async (_req, res) => {
    const done = await setupCompleted(ctx);
    res.json({ setupRequired: !done, setupTokenRequired: !done });
  });

  r.post('/', 'public', async (req, res) => {
    if (await setupCompleted(ctx)) throw notFound('Setup is not available');
    const body = SetupBody.parse(req.body);

    const expected = ctx.env.NEXTICKET_SETUP_TOKEN;
    // Always required: without it, whoever reaches a fresh server first could claim it.
    if (!expected) throw new HttpError(403, 'SETUP_TOKEN_NOT_CONFIGURED', 'Set NEXTICKET_SETUP_TOKEN on the server, then create the first Super Admin');
    if (!(body.setupToken && constantTimeEquals(body.setupToken, expected))) {
      await writeAudit(ctx.pool, { actorUserId: null, action: 'setup.rejected', outcome: 'DENIED', req }, ctx.logger);
      throw new HttpError(403, 'SETUP_TOKEN_INVALID', 'Setup token is missing or incorrect');
    }
    const problems = passwordProblems(body.password, body);
    if (problems.length) throw badRequest('Password does not meet the policy', problems.map((p) => `Password ${p}`));
    const passwordHash = await hashPassword(body.password);

    const user = await withTransaction(ctx.pool, async (conn) => {
      const [flag] = await conn.query<RowDataPacket[]>(
        "SELECT setting_value AS v FROM application_settings WHERE setting_key = 'system.setup_completed' FOR UPDATE",
      );
      const [existing] = await conn.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM users');
      if (flag[0]?.v === true || Number(existing[0]!.n) > 0) throw notFound('Setup is not available');

      let id: number;
      try {
        const [ins] = await conn.query('INSERT INTO users SET ?', [
          {
            full_name: body.fullName,
            email: body.email,
            username: body.username,
            password_hash: passwordHash,
            status: 'ACTIVE',
            is_protected: 1,
            password_changed_at: new Date(),
          },
        ]);
        id = (ins as { insertId: number }).insertId;
      } catch (err) {
        translateUserDuplicate(err);
      }
      await setUserRole(conn, id, 'SUPER_ADMIN', null);
      await conn.query(
        "UPDATE application_settings SET setting_value = CAST('true' AS JSON), updated_by = ? WHERE setting_key = 'system.setup_completed'",
        [id],
      );
      await writeAudit(conn, {
        actorUserId: id,
        action: 'setup.completed',
        entityType: 'user',
        entityId: id,
        details: { username: body.username },
        req,
      });
      return { id, username: body.username, email: body.email, fullName: body.fullName };
    });

    ctx.settings.invalidate('system.setup_completed');
    ctx.logger.info({ userId: user.id }, 'Initial Super Admin created; setup endpoint disabled');
    res.status(201).json({ user: { ...user, role: 'SUPER_ADMIN' } });
  });
}
