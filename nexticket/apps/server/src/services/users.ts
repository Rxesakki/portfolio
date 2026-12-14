import type { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { RoleCode } from '@nexticket/shared';
import { conflict, notFound } from '../lib/errors.js';

type Db = Pool | PoolConnection;

/** Columns safe to return to any client. Hashes, token data and lock counters never leave the server. */
const USER_COLUMNS = `
  u.id, u.full_name, u.email, u.username, u.designation, u.phone, u.status, u.is_protected,
  u.must_change_password, u.last_login_at, u.locked_until, u.created_at, u.updated_at, u.deleted_at,
  d.id AS department_id, d.name AS department_name,
  (SELECT r.code FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id
   ORDER BY FIELD(r.code, 'SUPER_ADMIN', 'IT_ENGINEER', 'NORMAL_USER') LIMIT 1) AS role`;

export interface UserView {
  id: number;
  fullName: string;
  email: string;
  username: string;
  department: { id: number; name: string } | null;
  designation: string | null;
  phone: string | null;
  role: RoleCode | null;
  status: string;
  isProtected: boolean;
  mustChangePassword: boolean;
  isLocked: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  engineerProfile?: EngineerProfileView | null;
}

export interface EngineerProfileView {
  skills: string[];
  categories: string[];
  maxOpenTickets: number | null;
  isAvailable: boolean;
}

function toView(r: RowDataPacket): UserView {
  return {
    id: Number(r.id),
    fullName: r.full_name,
    email: r.email,
    username: r.username,
    department: r.department_id ? { id: Number(r.department_id), name: r.department_name } : null,
    designation: r.designation ?? null,
    phone: r.phone ?? null,
    role: (r.role as RoleCode) ?? null,
    status: r.status,
    isProtected: !!r.is_protected,
    mustChangePassword: !!r.must_change_password,
    isLocked: r.status === 'LOCKED' || (!!r.locked_until && (r.locked_until as Date).getTime() > Date.now()),
    lastLoginAt: r.last_login_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at ?? null,
  };
}

export async function getEngineerProfile(db: Db, userId: number): Promise<EngineerProfileView | null> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT ep.skills, ep.max_open_tickets, ep.is_available,
            (SELECT JSON_ARRAYAGG(c.code) FROM engineer_categories ec JOIN ticket_categories c ON c.id = ec.category_id
             WHERE ec.user_id = ep.user_id) AS categories
     FROM engineer_profiles ep WHERE ep.user_id = ?`,
    [userId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    skills: (r.skills as string[] | null) ?? [],
    categories: ((r.categories as string[] | null) ?? []).sort(),
    maxOpenTickets: r.max_open_tickets == null ? null : Number(r.max_open_tickets),
    isAvailable: !!r.is_available,
  };
}

export async function findUser(db: Db, id: number, opts: { includeDeleted?: boolean } = {}): Promise<UserView> {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT ${USER_COLUMNS} FROM users u LEFT JOIN departments d ON d.id = u.department_id
     WHERE u.id = ? ${opts.includeDeleted ? '' : 'AND u.deleted_at IS NULL'}`,
    [id],
  );
  if (!rows[0]) throw notFound('User not found');
  const user = toView(rows[0]);
  if (user.role === 'IT_ENGINEER') user.engineerProfile = await getEngineerProfile(db, id);
  return user;
}

export interface UserFilter {
  role?: RoleCode;
  status?: string;
  departmentId?: number;
  q?: string;
  includeDeleted?: boolean;
  page: number;
  pageSize: number;
}

export async function listUsers(db: Db, f: UserFilter): Promise<{ items: UserView[]; total: number }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (!f.includeDeleted) where.push('u.deleted_at IS NULL');
  if (f.status) { where.push('u.status = ?'); params.push(f.status); }
  if (f.departmentId) { where.push('u.department_id = ?'); params.push(f.departmentId); }
  if (f.role) {
    where.push('EXISTS (SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = u.id AND r.code = ?)');
    params.push(f.role);
  }
  if (f.q) {
    // LIKE with escaped wildcards; values are always bound parameters.
    const like = `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push('(u.full_name LIKE ? OR u.email LIKE ? OR u.username LIKE ?)');
    params.push(like, like, like);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [count] = await db.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM users u ${clause}`, params);
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT ${USER_COLUMNS} FROM users u LEFT JOIN departments d ON d.id = u.department_id
     ${clause} ORDER BY u.full_name, u.id LIMIT ? OFFSET ?`,
    [...params, f.pageSize, (f.page - 1) * f.pageSize],
  );
  return { items: rows.map(toView), total: Number(count[0]!.n) };
}

export async function roleId(db: Db, code: RoleCode): Promise<number> {
  const [rows] = await db.query<RowDataPacket[]>('SELECT id FROM roles WHERE code = ?', [code]);
  if (!rows[0]) throw new Error(`Role ${code} missing from database`);
  return Number(rows[0].id);
}

export async function setUserRole(db: Db, userId: number, role: RoleCode, assignedBy: number | null): Promise<void> {
  await db.query('DELETE FROM user_roles WHERE user_id = ?', [userId]);
  await db.query('INSERT INTO user_roles (user_id, role_id, assigned_by) VALUES (?, ?, ?)', [
    userId,
    await roleId(db, role),
    assignedBy,
  ]);
  if (role === 'IT_ENGINEER') {
    await db.query('INSERT IGNORE INTO engineer_profiles (user_id) VALUES (?)', [userId]);
  }
}

/** Active, non-deleted Super Admins, locked FOR UPDATE inside a transaction. */
export async function countActiveSuperAdmins(conn: PoolConnection): Promise<number> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT u.id FROM users u
     JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
     WHERE r.code = 'SUPER_ADMIN' AND u.status = 'ACTIVE' AND u.deleted_at IS NULL FOR UPDATE`,
  );
  return rows.length;
}

/** Maps duplicate-key errors on users to a friendly 409. */
export function translateUserDuplicate(err: unknown): never {
  const e = err as { code?: string; sqlMessage?: string };
  if (e?.code === 'ER_DUP_ENTRY') {
    if (e.sqlMessage?.includes('uq_users_email')) throw conflict('A user with this email already exists');
    if (e.sqlMessage?.includes('uq_users_username')) throw conflict('This username is already taken');
    if (e.sqlMessage?.includes('uq_departments')) throw conflict('A department with this name or code already exists');
  }
  throw err;
}
