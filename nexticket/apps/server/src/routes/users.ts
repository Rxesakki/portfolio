import type { RowDataPacket } from 'mysql2/promise';
import type { Request } from 'express';
import { z } from 'zod';
import { CATEGORY_CODES, ROLE_CODES, USER_STATUSES } from '@nexticket/shared';
import { hashPassword, passwordProblems } from '../auth/passwords.js';
import { issuePasswordToken } from '../auth/password-tokens.js';
import type { SessionService } from '../auth/sessions.js';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { badRequest, conflict, forbidden, HttpError } from '../lib/errors.js';
import { cleanString, emailSchema, idParam, paged, paginationSchema, parseId, requiredString, usernameSchema } from '../lib/validation.js';
import { hasPermission, requireAuth, type SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';
import {
  countActiveSuperAdmins,
  findUser,
  getEngineerProfile,
  listUsers,
  setUserRole,
  translateUserDuplicate,
} from '../services/users.js';

const RoleSchema = z.enum(ROLE_CODES);

const EngineerSchema = z.object({
  skills: z.array(cleanString(60).pipe(z.string().min(1))).max(50).default([]),
  categoryCodes: z.array(z.enum(CATEGORY_CODES)).max(CATEGORY_CODES.length).default([]),
  maxOpenTickets: z.number().int().min(1).max(1000).nullable().default(null),
  isAvailable: z.boolean().default(true),
});

const CreateUserBody = z
  .object({
    fullName: requiredString(150),
    email: emailSchema,
    username: usernameSchema,
    departmentId: idParam.nullable().optional(),
    designation: cleanString(120).optional(),
    phone: cleanString(40).optional(),
    role: RoleSchema,
    status: z.enum(['ACTIVE', 'INACTIVE']).default('ACTIVE'),
    /** Either an initial password (user must change it on first login) or an invitation link. */
    password: z.string().max(256).optional(),
    invite: z.boolean().default(false),
    engineer: EngineerSchema.optional(),
  })
  .refine((b) => b.invite !== !!b.password, { message: 'Provide either password or invite: true', path: ['password'] });

const UpdateUserBody = z
  .object({
    fullName: requiredString(150),
    email: emailSchema,
    username: usernameSchema,
    departmentId: idParam.nullable(),
    designation: cleanString(120).nullable(),
    phone: cleanString(40).nullable(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'No changes supplied');

const ListQuery = paginationSchema.extend({
  role: RoleSchema.optional(),
  status: z.enum(USER_STATUSES).optional(),
  departmentId: idParam.optional(),
  q: cleanString(100).optional(),
  includeDeleted: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});

const ResetBody = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('link') }),
  z.object({ mode: z.literal('temporary'), temporaryPassword: z.string().max(256) }),
]);

/**
 * Tickets raised by email before this person had an account (or under their new address) are
 * linked to them, so they appear in their portal. Only unlinked tickets are touched.
 */
async function linkTicketsByEmail(conn: Parameters<typeof setUserRole>[0], userId: number, email: string): Promise<void> {
  await conn.query('UPDATE tickets SET requester_user_id = ? WHERE requester_user_id IS NULL AND requester_email = ?', [userId, email]);
}

async function setCategories(conn: Parameters<typeof setUserRole>[0], userId: number, codes: readonly string[]) {
  await conn.query('DELETE FROM engineer_categories WHERE user_id = ?', [userId]);
  if (codes.length) {
    await conn.query(
      `INSERT INTO engineer_categories (user_id, category_id)
       SELECT ?, id FROM ticket_categories WHERE code IN (?)`,
      [userId, codes],
    );
  }
}

const isSuperAdmin = (auth: { roles: readonly string[] }) => auth.roles.includes('SUPER_ADMIN');

export function registerUserRoutes(r: SecureRouter, ctx: AppContext, sessions: SessionService): void {
  /**
   * Only a Super Admin may act on a Super Admin's account. User-management permissions can be
   * delegated (e.g. password resets to engineers); this keeps such a delegate from taking over
   * or locking out an administrator.
   */
  async function guardTarget(auth: { roles: readonly string[] }, targetId: number): Promise<void> {
    if (isSuperAdmin(auth)) return;
    const [r] = await ctx.pool.query<RowDataPacket[]>(
      "SELECT 1 FROM user_roles ur JOIN roles ro ON ro.id = ur.role_id WHERE ur.user_id = ? AND ro.code = 'SUPER_ADMIN' LIMIT 1",
      [targetId],
    );
    if (r.length) throw forbidden('Only a Super Admin can change a Super Admin account');
  }

  r.get('/', { permission: 'users.view' }, async (req, res) => {
    const auth = requireAuth(req);
    const q = ListQuery.parse(req.query);
    if (q.includeDeleted && !hasPermission(auth, 'users.manage')) throw forbidden();
    const { items, total } = await listUsers(ctx.pool, q);
    res.json(paged(items, total, q.page, q.pageSize));
  });

  r.get('/:id', { permission: 'users.view' }, async (req, res) => {
    const auth = requireAuth(req);
    res.json(await findUser(ctx.pool, parseId(req.params.id), { includeDeleted: hasPermission(auth, 'users.manage') }));
  });

  r.post('/', { permission: 'users.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const body = CreateUserBody.parse(req.body);
    if (body.role !== 'NORMAL_USER' && !hasPermission(auth, 'users.change_role')) {
      throw forbidden('Assigning engineer or administrator roles requires the role-management permission');
    }
    if (body.role === 'SUPER_ADMIN' && !isSuperAdmin(auth)) throw forbidden('Only a Super Admin can create a Super Admin');
    if (body.engineer && body.role !== 'IT_ENGINEER') throw badRequest('Engineer details apply only to IT engineers');
    if (body.password) {
      const problems = passwordProblems(body.password, body);
      if (problems.length) throw badRequest('Password does not meet the policy', problems.map((p) => `Password ${p}`));
    }
    const passwordHash = body.password ? await hashPassword(body.password) : null;

    const result = await withTransaction(ctx.pool, async (conn) => {
      let id: number;
      try {
        const [ins] = await conn.query('INSERT INTO users SET ?', [
          {
            full_name: body.fullName,
            email: body.email,
            username: body.username,
            department_id: body.departmentId ?? null,
            designation: body.designation || null,
            phone: body.phone || null,
            password_hash: passwordHash,
            status: body.invite ? 'INVITED' : body.status,
            must_change_password: body.password ? 1 : 0,
            password_changed_at: body.password ? new Date() : null,
            created_by: auth.userId,
          },
        ]);
        id = (ins as { insertId: number }).insertId;
      } catch (err) {
        if ((err as { code?: string }).code === 'ER_NO_REFERENCED_ROW_2') throw badRequest('Department does not exist');
        translateUserDuplicate(err);
      }
      await setUserRole(conn, id, body.role, auth.userId);
      await linkTicketsByEmail(conn, id, body.email);
      if (body.role === 'IT_ENGINEER' && body.engineer) {
        await conn.query('UPDATE engineer_profiles SET skills = ?, max_open_tickets = ?, is_available = ? WHERE user_id = ?', [
          JSON.stringify(body.engineer.skills), body.engineer.maxOpenTickets, body.engineer.isAvailable ? 1 : 0, id,
        ]);
        await setCategories(conn, id, body.engineer.categoryCodes);
      }
      const invitation = body.invite ? await issuePasswordToken(conn, id, 'INVITE', auth.userId) : null;
      await writeAudit(conn, {
        actorUserId: auth.userId, action: 'user.created', entityType: 'user', entityId: id,
        details: { username: body.username, role: body.role, invited: body.invite }, req,
      });
      return { id, invitation };
    });

    const user = await findUser(ctx.pool, result.id);
    // The invitation token is shown once so the administrator can deliver it; only its hash is stored.
    res.status(201).json({ user, ...(result.invitation ? { invitation: result.invitation } : {}) });
  });

  r.patch('/:id', { permission: 'users.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const body = UpdateUserBody.parse(req.body);
    await guardTarget(auth, id);
    const before = await findUser(ctx.pool, id);
    const changes: Record<string, unknown> = {};
    if (body.fullName !== undefined) changes.full_name = body.fullName;
    if (body.email !== undefined) changes.email = body.email;
    if (body.username !== undefined) changes.username = body.username;
    if (body.departmentId !== undefined) changes.department_id = body.departmentId;
    if (body.designation !== undefined) changes.designation = body.designation || null;
    if (body.phone !== undefined) changes.phone = body.phone || null;
    await withTransaction(ctx.pool, async (conn) => {
      try {
        await conn.query('UPDATE users SET ? WHERE id = ?', [changes, id]);
      } catch (err) {
        if ((err as { code?: string }).code === 'ER_NO_REFERENCED_ROW_2') throw badRequest('Department does not exist');
        translateUserDuplicate(err);
      }
      if (body.email !== undefined) await linkTicketsByEmail(conn, id, body.email);
    });
    await writeAudit(ctx.pool, {
      actorUserId: auth.userId, action: 'user.updated', entityType: 'user', entityId: id,
      details: { fields: Object.keys(body), before: { email: before.email, username: before.username } }, req,
    }, ctx.logger);
    res.json(await findUser(ctx.pool, id));
  });

  /** Shared guard for actions that would remove someone's access. */
  async function changeAccess(
    req: Request,
    action: 'deactivate' | 'delete',
  ) {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    if (id === auth.userId) throw conflict(`You cannot ${action} your own account`);
    await guardTarget(auth, id);
    await withTransaction(ctx.pool, async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>('SELECT is_protected, status FROM users WHERE id = ? AND deleted_at IS NULL FOR UPDATE', [id]);
      if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'User not found');
      if (rows[0].is_protected) throw conflict(`The initial Super Admin account cannot be ${action}d`);
      await conn.query(
        action === 'delete'
          ? "UPDATE users SET status = 'INACTIVE', deleted_at = UTC_TIMESTAMP(3) WHERE id = ?"
          : "UPDATE users SET status = 'INACTIVE' WHERE id = ?",
        [id],
      );
      await sessions.revokeAllForUser(conn, id, action === 'delete' ? 'USER_DELETED' : 'USER_DEACTIVATED');
      await writeAudit(conn, { actorUserId: auth.userId, action: `user.${action}d`, entityType: 'user', entityId: id, req });
    });
    return id;
  }

  r.post('/:id/deactivate', { permission: 'users.manage' }, async (req, res) => {
    const id = await changeAccess(req, 'deactivate');
    res.json(await findUser(ctx.pool, id));
  });

  r.delete('/:id', { permission: 'users.manage' }, async (req, res) => {
    await changeAccess(req, 'delete');
    res.status(204).end();
  });

  r.post('/:id/activate', { permission: 'users.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    await guardTarget(auth, id);
    const [rows] = await ctx.pool.query<RowDataPacket[]>('SELECT password_hash, status FROM users WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'User not found');
    if (!rows[0].password_hash) throw conflict('This user has not accepted their invitation yet; issue a new invitation or set a password');
    await ctx.pool.query("UPDATE users SET status = 'ACTIVE', failed_login_count = 0, locked_until = NULL WHERE id = ?", [id]);
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'user.activated', entityType: 'user', entityId: id, req }, ctx.logger);
    res.json(await findUser(ctx.pool, id));
  });

  r.post('/:id/unlock', { permission: 'users.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    await findUser(ctx.pool, id);
    await ctx.pool.query(
      "UPDATE users SET failed_login_count = 0, locked_until = NULL, status = IF(status = 'LOCKED', 'ACTIVE', status) WHERE id = ?",
      [id],
    );
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'user.unlocked', entityType: 'user', entityId: id, req }, ctx.logger);
    res.json(await findUser(ctx.pool, id));
  });

  r.put('/:id/role', { permission: 'users.change_role' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const { role } = z.object({ role: RoleSchema }).parse(req.body);
    // Nobody changes their own role (no self-promotion), and only Super Admins create or
    // change Super Admins.
    if (role === 'SUPER_ADMIN' && !isSuperAdmin(auth)) throw forbidden('Only a Super Admin can grant the Super Admin role');
    if (id === auth.userId) throw conflict('You cannot change your own role');
    await guardTarget(auth, id);
    await withTransaction(ctx.pool, async (conn) => {
      const [rows] = await conn.query<RowDataPacket[]>(
        `SELECT u.is_protected, r.code AS role FROM users u
         LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id
         WHERE u.id = ? AND u.deleted_at IS NULL FOR UPDATE`,
        [id],
      );
      if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'User not found');
      const current = rows[0].role as string | null;
      if (current === role) return;
      if (current === 'SUPER_ADMIN') {
        if (rows[0].is_protected) throw conflict('The initial Super Admin cannot be demoted');
        if (id === auth.userId) throw conflict('You cannot remove your own Super Admin role');
        if ((await countActiveSuperAdmins(conn)) <= 1) throw conflict('At least one active Super Admin must remain');
      }
      await setUserRole(conn, id, role, auth.userId);
      await writeAudit(conn, { actorUserId: auth.userId, action: 'user.role_changed', entityType: 'user', entityId: id, details: { from: current, to: role }, req });
    });
    res.json(await findUser(ctx.pool, id));
  });

  r.put('/:id/engineer-profile', { permission: 'users.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const body = EngineerSchema.parse(req.body);
    const user = await findUser(ctx.pool, id);
    if (user.role !== 'IT_ENGINEER') throw conflict('This user is not an IT engineer');
    await withTransaction(ctx.pool, async (conn) => {
      await conn.query(
        `INSERT INTO engineer_profiles (user_id, skills, max_open_tickets, is_available) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE skills = VALUES(skills), max_open_tickets = VALUES(max_open_tickets), is_available = VALUES(is_available)`,
        [id, JSON.stringify(body.skills), body.maxOpenTickets, body.isAvailable ? 1 : 0],
      );
      await setCategories(conn, id, body.categoryCodes);
      await writeAudit(conn, { actorUserId: auth.userId, action: 'engineer.profile_updated', entityType: 'user', entityId: id, details: body, req });
    });
    res.json(await getEngineerProfile(ctx.pool, id));
  });

  r.post('/:id/reset-password', { permission: 'users.reset_password' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const body = ResetBody.parse(req.body);
    await guardTarget(auth, id);
    const user = await findUser(ctx.pool, id);
    if (user.isProtected && id !== auth.userId && !auth.isProtected) {
      // Another admin may reset it (recovery), but it is always audited below.
      ctx.logger.warn({ actor: auth.userId, target: id }, 'Protected Super Admin password reset by another admin');
    }
    let hash: string | null = null;
    if (body.mode === 'temporary') {
      const problems = passwordProblems(body.temporaryPassword, user);
      if (problems.length) throw badRequest('Password does not meet the policy', problems.map((p) => `Password ${p}`));
      hash = await hashPassword(body.temporaryPassword);
    }
    const out = await withTransaction(ctx.pool, async (conn) => {
      let link: { token: string; expiresAt: Date } | null = null;
      if (hash) {
        await conn.query(
          `UPDATE users SET password_hash = ?, must_change_password = 1, password_changed_at = UTC_TIMESTAMP(3),
                  failed_login_count = 0, locked_until = NULL WHERE id = ?`,
          [hash, id],
        );
      } else {
        link = await issuePasswordToken(conn, id, user.status === 'INVITED' ? 'INVITE' : 'RESET', auth.userId);
      }
      await sessions.revokeAllForUser(conn, id, 'ADMIN_PASSWORD_RESET');
      await writeAudit(conn, { actorUserId: auth.userId, action: 'user.password_reset', entityType: 'user', entityId: id, details: { mode: body.mode }, req });
      return link;
    });
    res.json(out ? { resetToken: out.token, expiresAt: out.expiresAt } : { mustChangePassword: true });
  });

  r.get('/:id/login-history', { permission: 'login_history.view' }, async (req, res) => {
    const id = parseId(req.params.id);
    const { page, pageSize } = paginationSchema.parse(req.query);
    const [count] = await ctx.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM login_history WHERE user_id = ?', [id]);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, login_identifier AS identifier, success, failure_reason AS failureReason, ip_address AS ipAddress,
              user_agent AS userAgent, client_type AS clientType, created_at AS createdAt
       FROM login_history WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [id, pageSize, (page - 1) * pageSize],
    );
    res.json(paged(rows, Number(count[0]!.n), page, pageSize));
  });

  r.get('/:id/activity', { permission: 'audit.view' }, async (req, res) => {
    const id = parseId(req.params.id);
    const { page, pageSize } = paginationSchema.parse(req.query);
    const [count] = await ctx.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM audit_logs WHERE actor_user_id = ?', [id]);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, action, entity_type AS entityType, entity_id AS entityId, outcome, ip_address AS ipAddress,
              details, created_at AS createdAt
       FROM audit_logs WHERE actor_user_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      [id, pageSize, (page - 1) * pageSize],
    );
    res.json(paged(rows, Number(count[0]!.n), page, pageSize));
  });
}
