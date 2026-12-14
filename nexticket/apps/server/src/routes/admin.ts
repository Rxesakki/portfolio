import type { RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { ALL_PERMISSION_CODES, PERMISSIONS, ROLE_CODES, type PermissionCode } from '@nexticket/shared';
import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { conflict, notFound } from '../lib/errors.js';
import { cleanString, idParam, paged, paginationSchema, parseId, requiredString } from '../lib/validation.js';
import { requireAuth, type SecureRouter } from '../security/access.js';
import { writeAudit } from '../security/audit.js';
import { translateUserDuplicate } from '../services/users.js';

/** Roles & permissions (Module 07/08). */
export function registerRoleRoutes(r: SecureRouter, ctx: AppContext): void {
  r.get('/', { anyPermission: ['users.view', 'roles.manage'] }, async (_req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT r.code, r.name, r.description, r.is_system,
              (SELECT COUNT(*) FROM user_roles ur JOIN users u ON u.id = ur.user_id
               WHERE ur.role_id = r.id AND u.deleted_at IS NULL) AS user_count,
              (SELECT JSON_ARRAYAGG(p.code) FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
               WHERE rp.role_id = r.id) AS permissions
       FROM roles r ORDER BY FIELD(r.code, 'SUPER_ADMIN', 'IT_ENGINEER', 'NORMAL_USER'), r.code`,
    );
    res.json({
      items: rows.map((r) => ({
        code: r.code,
        name: r.name,
        description: r.description,
        isSystem: !!r.is_system,
        userCount: Number(r.user_count),
        permissions: ((r.permissions as string[] | null) ?? []).sort(),
      })),
    });
  });

  r.get('/permissions', { permission: 'roles.manage' }, (_req, res) => {
    res.json({
      items: ALL_PERMISSION_CODES.map((code) => ({ code, module: code.split('.')[0], description: PERMISSIONS[code] })),
    });
  });

  r.put('/:code/permissions', { permission: 'roles.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const code = z.enum(ROLE_CODES).parse(req.params.code);
    if (code === 'SUPER_ADMIN') throw conflict('Super Admin always has every permission and cannot be changed');
    const { permissions } = z
      .object({ permissions: z.array(z.enum(ALL_PERMISSION_CODES as [PermissionCode, ...PermissionCode[]])).max(200) })
      .parse(req.body);
    const unique = [...new Set(permissions)];
    await withTransaction(ctx.pool, async (conn) => {
      const [roleRows] = await conn.query<RowDataPacket[]>('SELECT id FROM roles WHERE code = ? FOR UPDATE', [code]);
      const roleId = roleRows[0]?.id;
      if (!roleId) throw notFound('Role not found');
      const [beforeRows] = await conn.query<RowDataPacket[]>(
        'SELECT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ?',
        [roleId],
      );
      const before = beforeRows.map((b) => b.code as string);
      await conn.query('DELETE FROM role_permissions WHERE role_id = ?', [roleId]);
      if (unique.length) {
        await conn.query(
          'INSERT INTO role_permissions (role_id, permission_id) SELECT ?, id FROM permissions WHERE code IN (?)',
          [roleId, unique],
        );
      }
      await writeAudit(conn, {
        actorUserId: auth.userId, action: 'role.permissions_changed', entityType: 'role', entityId: code,
        details: {
          added: unique.filter((p) => !before.includes(p)),
          removed: before.filter((p) => !unique.includes(p as PermissionCode)),
        },
        req,
      });
    });
    res.json({ code, permissions: unique.sort() });
  });
}

const DepartmentBody = z.object({
  name: requiredString(120),
  code: cleanString(40).nullable().optional(),
  isActive: z.boolean().optional(),
});

export function registerDepartmentRoutes(r: SecureRouter, ctx: AppContext): void {
  r.get('/', { anyPermission: ['users.view', 'users.manage'] }, async (_req, res) => {
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT d.id, d.name, d.code, d.is_active AS isActive,
              (SELECT COUNT(*) FROM users u WHERE u.department_id = d.id AND u.deleted_at IS NULL) AS userCount
       FROM departments d ORDER BY d.name`,
    );
    res.json({ items: rows.map((d) => ({ ...d, isActive: !!d.isActive, userCount: Number(d.userCount) })) });
  });

  r.post('/', { permission: 'users.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const body = DepartmentBody.parse(req.body);
    let id: number;
    try {
      const [ins] = await ctx.pool.query('INSERT INTO departments SET ?', [
        { name: body.name, code: body.code || null, is_active: body.isActive === false ? 0 : 1 },
      ]);
      id = (ins as { insertId: number }).insertId;
    } catch (err) {
      translateUserDuplicate(err);
    }
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'department.created', entityType: 'department', entityId: id, details: body, req }, ctx.logger);
    res.status(201).json({ id, name: body.name, code: body.code || null, isActive: body.isActive !== false });
  });

  r.patch('/:id', { permission: 'users.manage' }, async (req, res) => {
    const auth = requireAuth(req);
    const id = parseId(req.params.id);
    const body = DepartmentBody.partial().parse(req.body);
    const changes: Record<string, unknown> = {};
    if (body.name !== undefined) changes.name = body.name;
    if (body.code !== undefined) changes.code = body.code || null;
    if (body.isActive !== undefined) changes.is_active = body.isActive ? 1 : 0;
    if (!Object.keys(changes).length) throw conflict('No changes supplied');
    try {
      const [upd] = await ctx.pool.query('UPDATE departments SET ? WHERE id = ?', [changes, id]);
      if ((upd as { affectedRows: number }).affectedRows === 0) throw notFound('Department not found');
    } catch (err) {
      translateUserDuplicate(err);
    }
    await writeAudit(ctx.pool, { actorUserId: auth.userId, action: 'department.updated', entityType: 'department', entityId: id, details: body, req }, ctx.logger);
    res.json({ id, ...body });
  });
}

const LoginHistoryQuery = paginationSchema.extend({
  userId: idParam.optional(),
  success: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
});

const AuditQuery = paginationSchema.extend({
  actorUserId: idParam.optional(),
  action: cleanString(80).optional(),
  entityType: cleanString(50).optional(),
  entityId: cleanString(64).optional(),
  outcome: z.enum(['SUCCESS', 'DENIED', 'FAILURE']).optional(),
});

export function registerLogRoutes(loginHistory: SecureRouter, audit: SecureRouter, ctx: AppContext): void {
  loginHistory.get('/', { permission: 'login_history.view' }, async (req, res) => {
    const q = LoginHistoryQuery.parse(req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.userId) { where.push('lh.user_id = ?'); params.push(q.userId); }
    if (q.success !== undefined) { where.push('lh.success = ?'); params.push(q.success ? 1 : 0); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [count] = await ctx.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM login_history lh ${clause}`, params);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT lh.id, lh.user_id AS userId, u.full_name AS userName, lh.login_identifier AS identifier, lh.success,
              lh.failure_reason AS failureReason, lh.ip_address AS ipAddress, lh.client_type AS clientType,
              lh.created_at AS createdAt
       FROM login_history lh LEFT JOIN users u ON u.id = lh.user_id
       ${clause} ORDER BY lh.created_at DESC, lh.id DESC LIMIT ? OFFSET ?`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
    );
    res.json(paged(rows.map((r) => ({ ...r, success: !!r.success })), Number(count[0]!.n), q.page, q.pageSize));
  });

  audit.get('/', { permission: 'audit.view' }, async (req, res) => {
    const q = AuditQuery.parse(req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    for (const [col, val] of [
      ['a.actor_user_id', q.actorUserId], ['a.action', q.action], ['a.entity_type', q.entityType],
      ['a.entity_id', q.entityId], ['a.outcome', q.outcome],
    ] as const) {
      if (val !== undefined) { where.push(`${col} = ?`); params.push(val); }
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [count] = await ctx.pool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM audit_logs a ${clause}`, params);
    const [rows] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT a.id, a.actor_user_id AS actorUserId, u.full_name AS actorName, a.action, a.entity_type AS entityType,
              a.entity_id AS entityId, a.outcome, a.ip_address AS ipAddress, a.request_id AS requestId,
              a.details, a.created_at AS createdAt
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
       ${clause} ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`,
      [...params, q.pageSize, (q.page - 1) * q.pageSize],
    );
    res.json(paged(rows, Number(count[0]!.n), q.page, q.pageSize));
  });
}
