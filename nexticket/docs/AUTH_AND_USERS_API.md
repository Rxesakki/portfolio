# Authentication, Users & RBAC API

All endpoints are under `/api`, take and return JSON, and send `Cache-Control: no-store`.
Authenticated calls send `Authorization: Bearer <accessToken>`.

## Security model

| Concern | How it works |
|---------|--------------|
| Passwords | Argon2id (19 MiB, t=2, p=1). Policy: 12–128 characters, a letter and a digit, not a common password, must not contain the username or the email's local part. |
| Access token | HS256 JWT, 15 minutes by default (`ACCESS_TOKEN_TTL_SECONDS`). It carries only the user id and a session-family id. |
| Refresh token | 256-bit random value, 14 days by default, stored only as a SHA-256 hash. It rotates on every `/auth/refresh`. Replaying an already-used token revokes the whole session family. |
| Per-request checks | Every request reloads the user's status and permissions from MySQL and checks that the session family is still active. Deactivation, role changes and logout therefore take effect on the very next request. |
| Deny by default | Routes are registered through `SecureRouter`, which requires an access rule on every route. Only 6 routes are public. A test asserts that exact list and calls every other route without a token, expecting 401. |
| Lockout | After `security.max_failed_logins` failures (default 5) the account locks for `security.lockout_minutes` (default 15), even if the next password is correct. An admin can `unlock`. |
| Rate limit | `LOGIN_RATE_LIMIT_PER_MINUTE` per client IP + account on login, refresh, password change and password reset. |
| User enumeration | Unknown users and wrong passwords return the same 401 with the same timing (a dummy hash is verified). |
| First-run setup | `POST /setup` needs `NEXTICKET_SETUP_TOKEN` (mandatory in production). It runs once under a row lock, then answers 404. |
| Initial Super Admin | `is_protected`: it cannot be deleted, deactivated or demoted by anyone. Admins also cannot deactivate, delete or demote themselves. |
| Audit | Logins, lockouts, token reuse, every user/role/department change and every denied access attempt (`access.denied`) are written to `audit_logs`, with secret-looking fields redacted. |
| Forced change | Users created with an initial password, or given a temporary one, can only call `/auth/me`, `/auth/change-password` and `/auth/logout*` until they change it (`403 PASSWORD_CHANGE_REQUIRED`). |

## Endpoints

| Method & path | Access | Purpose |
|---------------|--------|---------|
| GET `/setup/status` | public | `{ setupRequired, setupTokenRequired }` |
| POST `/setup` | public, one-time | Create the initial Super Admin |
| POST `/auth/login` | public | `{ identifier, password, clientType? }` returns tokens + user |
| POST `/auth/refresh` | public | Rotate the refresh token |
| POST `/auth/logout` | public | Revoke the session of a refresh token (always 204) |
| POST `/auth/password-reset` | public | Complete a reset link or invitation: `{ token, newPassword }` |
| POST `/auth/logout-all` | signed in | Revoke all of my sessions |
| GET `/auth/me` | signed in | Profile, role and effective permissions |
| GET `/auth/sessions` | signed in | My active sessions |
| GET `/auth/login-history` | signed in | My own login history |
| POST `/auth/change-password` | signed in | Change password; signs out my other devices |
| GET `/users` | `users.view` | Filter by `role`, `status`, `departmentId`, `q`; paginated. `includeDeleted` needs `users.manage` |
| GET `/users/:id` | `users.view` | |
| POST `/users` | `users.manage` (+ `users.change_role` for non-normal roles) | Create with `password` (must change at first login) or `invite: true` (returns a one-time invitation token) |
| PATCH `/users/:id` | `users.manage` | Profile fields |
| POST `/users/:id/deactivate` · `/activate` · `/unlock` | `users.manage` | |
| DELETE `/users/:id` | `users.manage` | Soft delete; history is kept |
| PUT `/users/:id/role` | `users.change_role` | `{ role }` |
| PUT `/users/:id/engineer-profile` | `users.manage` | Skills, assigned categories, workload cap, availability |
| POST `/users/:id/reset-password` | `users.reset_password` | `{ mode: 'link' }` returns a one-time token (24h); `{ mode: 'temporary', temporaryPassword }` forces a change |
| GET `/users/:id/login-history` | `login_history.view` | |
| GET `/users/:id/activity` | `audit.view` | Audit entries by that user |
| GET `/roles` | `users.view` or `roles.manage` | Roles with user counts and permissions |
| GET `/roles/permissions` | `roles.manage` | Permission catalogue |
| PUT `/roles/:code/permissions` | `roles.manage` | Replace a role's grants (Super Admin is fixed) |
| GET `/departments` | `users.view` or `users.manage` | |
| POST `/departments` · PATCH `/departments/:id` | `users.manage` | |
| GET `/login-history` | `login_history.view` | All logins, filter by `userId`, `success` |
| GET `/audit-logs` | `audit.view` | Filter by actor, action, entity, outcome |

Errors always have the shape `{ "error": { "code", "message", "details?", "requestId" } }`.

## Not yet included

- **Self-service "forgot password" email.** It needs outbound mail (Phase 4, Microsoft Graph). Until then an administrator issues the reset link, or an invitation link, and the API returns that token once for the admin to deliver.
- **Desktop token storage** in the OS keychain (Electron `safeStorage`) comes with the desktop shell in Phase 12.
