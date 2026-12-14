import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import type { PermissionCode, RoleCode } from '@nexticket/shared';
import type { AppContext } from '../context.js';
import { HttpError, unauthorized } from '../lib/errors.js';
import type { SessionService } from '../auth/sessions.js';
import { writeAudit } from './audit.js';

export interface AuthContext {
  userId: number;
  familyId: string;
  username: string;
  fullName: string;
  email: string;
  isProtected: boolean;
  mustChangePassword: boolean;
  roles: RoleCode[];
  permissions: Set<PermissionCode>;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/**
 * Access rule every route must declare. There is no default: a route registered through
 * SecureRouter without one doesn't compile, and 'public' has to be written out explicitly.
 *
 * - public: no authentication (login, refresh, health, first-time setup)
 * - { user: true }: any signed-in, active user (own profile, logout)
 * - { permission }: signed in and holding the permission
 * - { anyPermission }: signed in and holding at least one of them
 *
 * Users who must change their password can reach only routes marked allowPendingPasswordChange.
 */
export type Access =
  | 'public'
  | ({ allowPendingPasswordChange?: boolean } & (
      | { user: true }
      | { permission: PermissionCode }
      | { anyPermission: readonly PermissionCode[] }
    ));

export interface RouteRecord {
  method: string;
  path: string;
  access: Access;
}

export function hasPermission(auth: AuthContext | undefined, p: PermissionCode): boolean {
  return !!auth?.permissions.has(p);
}

/** Verifies the bearer token, then loads the user and their permissions fresh from MySQL on
 * every request, so deactivation, role changes and logout take effect immediately. */
export function authenticate(ctx: AppContext, sessions: SessionService): RequestHandler {
  return async (req, _res, next) => {
    const header = req.get('authorization') ?? '';
    const m = /^Bearer ([A-Za-z0-9._-]+)$/.exec(header);
    if (!m) return next(unauthorized());
    const claims = await ctx.tokens.verifyAccess(m[1]!);
    if (!claims) return next(new HttpError(401, 'TOKEN_INVALID', 'Session expired or invalid, please sign in again'));
    const userId = Number(claims.sub);
    if (!Number.isSafeInteger(userId)) return next(unauthorized());

    const [users] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT id, username, full_name, email, status, is_protected, must_change_password, deleted_at
       FROM users WHERE id = ?`,
      [userId],
    );
    const u = users[0];
    if (!u || u.deleted_at || u.status !== 'ACTIVE') {
      return next(new HttpError(401, 'ACCOUNT_UNAVAILABLE', 'Account is not active'));
    }
    if (!(await sessions.isFamilyActive(claims.sid, userId))) {
      return next(new HttpError(401, 'SESSION_REVOKED', 'Session has ended, please sign in again'));
    }
    const [grants] = await ctx.pool.query<RowDataPacket[]>(
      `SELECT r.code AS role, p.code AS permission
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       LEFT JOIN permissions p ON p.id = rp.permission_id
       WHERE ur.user_id = ?`,
      [userId],
    );
    req.auth = {
      userId,
      familyId: claims.sid,
      username: u.username as string,
      fullName: u.full_name as string,
      email: u.email as string,
      isProtected: !!u.is_protected,
      mustChangePassword: !!u.must_change_password,
      roles: [...new Set(grants.map((g) => g.role as RoleCode))],
      permissions: new Set(grants.filter((g) => g.permission).map((g) => g.permission as PermissionCode)),
    };
    next();
  };
}

function authorize(ctx: AppContext, access: Exclude<Access, 'public'>): RequestHandler {
  return async (req, _res, next) => {
    const auth = req.auth;
    if (!auth) return next(unauthorized());
    if (auth.mustChangePassword && !access.allowPendingPasswordChange) {
      return next(new HttpError(403, 'PASSWORD_CHANGE_REQUIRED', 'You must change your password before continuing'));
    }
    const required = 'permission' in access ? [access.permission] : 'anyPermission' in access ? access.anyPermission : [];
    if (required.length === 0 || required.some((p) => auth.permissions.has(p))) return next();

    await writeAudit(
      ctx.pool,
      {
        actorUserId: auth.userId,
        action: 'access.denied',
        outcome: 'DENIED',
        details: { method: req.method, path: req.originalUrl.split('?')[0], required },
        req,
      },
      ctx.logger,
    );
    next(new HttpError(403, 'FORBIDDEN', 'You do not have permission to perform this action'));
  };
}

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** Router wrapper that forces an access rule on every route and records what was registered. */
export class SecureRouter {
  readonly router = Router();
  readonly routes: RouteRecord[] = [];
  private readonly authn: RequestHandler;

  constructor(private readonly ctx: AppContext, sessions: SessionService, private readonly prefix = '') {
    this.authn = authenticate(ctx, sessions);
  }

  private add(method: Method, path: string, access: Access, handlers: RequestHandler[]): void {
    if (handlers.length === 0) throw new Error(`Route ${method.toUpperCase()} ${path} has no handler`);
    const guards = access === 'public' ? [] : [this.authn, authorize(this.ctx, access)];
    this.router[method](path, ...guards, ...handlers);
    this.routes.push({ method: method.toUpperCase(), path: this.prefix + path, access });
  }

  get(path: string, access: Access, ...h: RequestHandler[]) { this.add('get', path, access, h); }
  post(path: string, access: Access, ...h: RequestHandler[]) { this.add('post', path, access, h); }
  put(path: string, access: Access, ...h: RequestHandler[]) { this.add('put', path, access, h); }
  patch(path: string, access: Access, ...h: RequestHandler[]) { this.add('patch', path, access, h); }
  delete(path: string, access: Access, ...h: RequestHandler[]) { this.add('delete', path, access, h); }
}

/** Narrows req.auth for handlers behind a non-public rule. */
export function requireAuth(req: Request): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

export type Handler = (req: Request, res: Response, next: NextFunction) => unknown;
