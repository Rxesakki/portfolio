# Security (Module 09) and the Phase 11 review

## Controls

| Spec requirement | How NexTicket does it |
|---|---|
| Secure login, password hashing | Argon2id (19 MiB, t=2), rehash on sign-in. One answer for every failed sign-in (unknown, wrong, locked, inactive), with equal work for unknown accounts |
| Access token management | Short-lived JWT (HS256 pinned, issuer and audience checked, 15 min default). User, status, permissions and session are re-checked from MySQL on every request, so sign-out, deactivation and role changes apply at once |
| Refresh token rotation | 256-bit opaque tokens stored as SHA-256, rotated on every use. Reusing an old token revokes the whole session |
| Session management | Sessions list, logout, logout-all. Sessions expire after 14 days without use and **30 days after sign-in at most** (`SESSION_MAX_AGE_DAYS`) |
| Password reset | Self-service **Forgot password?** (emailed link) and administrator-issued links. Links are 24 h, single use, hashed at rest, carried in the URL fragment, and replaced by newer links or a password change. A reset signs out every session |
| Account lockout | 5 failed attempts lock for 15 min (settings). Each attempt is reserved in one atomic update **before** the password is checked, so concurrent guesses can't slip past the lock |
| Rate limits | Sign-in: per IP and account (identifier normalised for case, spaces and accents) plus a per-IP cap. Refresh and reset: per token. Password change: per user |
| RBAC, permission validation | Every route declares its rule; deny by default. A reviewed inventory of all routes (`apps/server/test/__snapshots__/access-rules.txt`) fails the tests if any rule changes unreviewed. Only Super Admins may act on Super Admin accounts or grant that role; nobody changes their own role |
| Audit logging | Sign-in failures and lockouts, token reuse, password changes and resets, user, role and permission changes, denied access, setup, reports, backups and restores |
| HTTPS | Nginx terminates TLS (Phase 12). Graph and public URLs must be https in production. MySQL over verified TLS |
| Input validation | zod schemas on every body and query (unknown fields rejected). Hostile-input sweep over every route: no 5xx |
| SQL injection | Parameters bound everywhere; the only dynamic SQL fragments are constants or allow-listed (sort columns). LIKE wildcards are escaped |
| XSS | React escaping; no raw HTML sinks in the web app. Email HTML is sanitised server-side and shown in a sandboxed frame. Strict CSP (`script-src 'self'` + hash, no eval). API responses use `default-src 'none'` |
| Secure file uploads | Extension allow-list (no html/svg), executable content refused, size limits, server-generated storage keys, checksum re-checked on download, downloads served as attachments with `nosniff` and a sandbox CSP |
| Credential storage | Mailbox secrets AES-256-GCM in MySQL (key from `NEXTICKET_ENCRYPTION_KEY`), never returned. Backups encrypted with the same key. No secrets in code |
| First-time setup | Needs `NEXTICKET_SETUP_TOKEN` (always). One protected Super Admin even under races; the endpoint disappears afterwards |
| Inbound email | A sender counts as staff or a ticket participant only if Exchange authenticated them (internal mail, or DMARC or composite authentication pass for the From domain). Otherwise the mail becomes a new ticket marked "sender not verified" |
| Logs | Secrets redacted by field and scrubbed from text (bearer tokens, JWTs, `password=` style values, URL credentials). SQL text of database errors is redacted. Request paths are logged without query strings |

## Phase 11 review

The review had three parts:
- **Three independent code reviews:** authentication and access control; untrusted input, files and data; the web app.
- **Two black-box sweeps:** every route called as every role, and every route given hostile input.
- **A dependency audit:** `npm audit` reports 0 vulnerabilities.

No critical issues were found, and no broken per-ticket access control. Each finding below was verified in the code, fixed with a test that failed first, and mutation-checked where it matters.

| Finding | Severity | Fix |
|---|---|---|
| Concurrent sign-in guesses all evaluated before the lock is set; identifier spelling multiplied the rate limit | Medium | Atomic attempt reservation; normalised limiter key; per-IP cap |
| Token refresh limited per IP: one office NAT shares 10 refreshes a minute | Medium (availability) | Limited per token, plus a high per-IP cap |
| Delegated user admins (e.g. engineers given password resets) could take over Super Admin accounts or promote themselves | Medium (if delegated) | Only Super Admins act on Super Admin accounts or grant the role; no self role change |
| Forged From address trusted: a fake "engineer" could post into any ticket | Medium | Exchange authentication results decide; unverified mail becomes a new, marked ticket (setting `email.require_verified_sender`) |
| Backups could corrupt non-Latin text split across chunks, and verification wouldn't notice | Medium (integrity) | Streaming UTF-8 decoding; per-table content hashes checked on verify |
| Different status codes revealed locked or inactive accounts, and confirmed passwords of inactive ones | Low | One answer for every failure |
| Reset links survived a password change; sessions could be refreshed forever | Low | Links voided on password change; 30-day absolute session lifetime |
| Setup token only enforced in production | Low | Always required |
| Analytics export accepted invalid dates (500) and put them into the file name | Low | Same date validation as Analytics; file name sanitised |
| Failed SQL (with email contents) could reach server logs | Low | `err.sql`/`err.sqlMessage` redacted |
| Requesters could see FORWARD messages to third parties | Low | Forwards are staff-only |
| Restore read the backup twice: the file could be swapped in between | Hardening | Restore verifies and reads one private copy |
| A network blip or proxy error during token refresh signed users out | Low (availability) | Only a definite 401 ends the session; otherwise "Can't reach the server" |
| Notification links navigated without a check | Hardening | Only in-app paths are followed |
| The web app had no page for reset or invitation links | Gap | Forgot-password and reset pages |

### Accepted or deferred

- ~~Clickjacking~~ done in Phase 12: Nginx sends `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`.
- **Refresh token in `sessionStorage` (web client):** script can read it, so an XSS would expose it. The mitigation is the strict CSP and the absence of HTML sinks. An HttpOnly cookie would also let tabs share a session; not done. The Windows app keeps it encrypted with DPAPI instead.
- **Duplicated browser tab:** it copies the refresh token, and both tabs then rotate it. Reuse detection then signs both out. That is safe, but an inconvenience.
- **`style-src 'unsafe-inline'`:** needed by the chart library. It can only be exploited together with an HTML injection, and none exists.
- ~~Trusted proxy~~ done in Phase 12:
  - the API isn't published; only Nginx reaches it;
  - Nginx overwrites `X-Forwarded-For`, and a forged header was shown to be ignored;
  - behind Cloudflare, add `real_ip_header` (see `docs/DEPLOYMENT.md`).
- Phase 12 also added:
  - attachment malware scanning (ClamAV);
  - required TLS to MySQL;
  - secrets as Docker secrets from the fleet store.
- **Engineers see all tickets by default** (`tickets.view_all`). This is a policy choice; remove that permission for assigned-only visibility.
