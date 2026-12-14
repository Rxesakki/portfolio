import { describe, expect, it } from 'vitest';
import { senderVerified } from '../src/email/sender-auth.js';
import { createLogger } from '../src/lib/logger.js';
import {
  ALL_PERMISSION_CODES,
  canTransition,
  DEFAULT_ROLE_PERMISSIONS,
  formatTicketNumber,
  parseTicketNumber,
} from '@nexticket/shared';
import { ConfigError, parseEnv } from '../src/config/env.js';
import { ticketYear } from '../src/db/ticket-sequence.js';
import { hashPassword, needsRehash, passwordProblems, verifyPassword } from '../src/auth/passwords.js';
import type { RowDataPacket } from 'mysql2/promise';
import type { PermissionCode, RoleCode } from '@nexticket/shared';
import { categorize } from '../src/services/categorize.js';
import { allowedActions, canSeeTicket, fulltextTerms, resolutionMinutes, statusChangeProblem, visibilityPredicate } from '../src/services/tickets.js';
import type { AuthContext } from '../src/security/access.js';
import { istDate, likeContains } from '../src/lib/validation.js';
import { randomBytes as rb } from 'node:crypto';
import { SecretBox } from '../src/security/secret-box.js';
import { evaluateFilters, regexProblem, safeRegexTest, type FilterRule } from '../src/email/filters.js';
import { GraphClient, mapMessage } from '../src/email/graph-client.js';
import { htmlToText, stripQuotedReply, decodeEntities } from '../src/email/html.js';
import { referencedIds, subjectTicketNumber } from '../src/email/processor.js';
import { AttachmentStore, extensionOf, safeFileName } from '../src/storage/attachment-store.js';
import { outboundSubject } from '../src/routes/ticket-mail.js';
import { sanitizeEmailHtml, textToHtml } from '../src/email/sanitize.js';
import { attachmentProblem, executableContent } from '../src/storage/attachment-policy.js';
import { addDays, istToday, monthsEnding, resolveRange } from '../src/services/analytics.js';

const validEnv = {
  DB_HOST: 'db',
  DB_USER: 'nexticket',
  DB_PASSWORD: 'x',
  DB_NAME: 'nexticket',
  NEXTICKET_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  JWT_ACCESS_SECRET: 'a'.repeat(43),
};

describe('ticket numbers', () => {
  it('formats TKT-YYYY-NNNNNN', () => {
    expect(formatTicketNumber(2026, 1)).toBe('TKT-2026-000001');
    expect(formatTicketNumber(2026, 123456)).toBe('TKT-2026-123456');
    expect(formatTicketNumber(2026, 1234567)).toBe('TKT-2026-1234567');
  });
  it('rejects invalid input', () => {
    expect(() => formatTicketNumber(2026, 0)).toThrow(RangeError);
    expect(() => formatTicketNumber(26, 1)).toThrow(RangeError);
  });
  it('parses round-trip', () => {
    expect(parseTicketNumber('TKT-2026-000042')).toEqual({ year: 2026, sequence: 42 });
    expect(parseTicketNumber('TKT-26-1')).toBeNull();
  });
  it('uses the Asia/Kolkata year', () => {
    // 2026-12-31 20:00 UTC is 2027-01-01 01:30 IST
    expect(ticketYear(new Date('2026-12-31T20:00:00Z'))).toBe(2027);
    expect(ticketYear(new Date('2026-12-31T18:00:00Z'))).toBe(2026);
  });
});

describe('status transitions', () => {
  it('allows the documented lifecycle', () => {
    expect(canTransition('OPEN', 'IN_PROGRESS')).toBe(true);
    expect(canTransition('IN_PROGRESS', 'WAITING_FOR_RESPONSE')).toBe(true);
    expect(canTransition('WAITING_FOR_RESPONSE', 'COMPLETED')).toBe(true);
    expect(canTransition('COMPLETED', 'REOPENED')).toBe(true);
    expect(canTransition('REOPENED', 'IN_PROGRESS')).toBe(true);
  });
  it('blocks invalid transitions', () => {
    expect(canTransition('COMPLETED', 'OPEN')).toBe(false);
    expect(canTransition('COMPLETED', 'IN_PROGRESS')).toBe(false);
    expect(canTransition('OPEN', 'REOPENED')).toBe(false);
  });
});

describe('default role permissions', () => {
  it('gives Super Admin everything', () => {
    expect([...DEFAULT_ROLE_PERMISSIONS.SUPER_ADMIN].sort()).toEqual([...ALL_PERMISSION_CODES].sort());
  });
  it('keeps normal users away from internal and admin capabilities', () => {
    const user = new Set(DEFAULT_ROLE_PERMISSIONS.NORMAL_USER);
    for (const p of [
      'tickets.view_all',
      'tickets.notes_internal',
      'tickets.history_view',
      'settings.manage',
      'settings.database',
      'analytics.view_all',
      'analytics.view_engineering',
      'users.view',
      'audit.view',
    ] as const) {
      expect(user.has(p), p).toBe(false);
    }
  });
  it('does not let engineers administer the system', () => {
    const eng = new Set(DEFAULT_ROLE_PERMISSIONS.IT_ENGINEER);
    for (const p of ['users.manage', 'roles.manage', 'settings.manage', 'settings.database', 'backups.manage'] as const) {
      expect(eng.has(p), p).toBe(false);
    }
  });
});

describe('password policy and hashing', () => {
  it('accepts strong passwords and explains weak ones', () => {
    expect(passwordProblems('Harbor-Lantern-2026')).toEqual([]);
    expect(passwordProblems('short1')).toContain('must be at least 12 characters');
    expect(passwordProblems('onlyletterslong')).toContain('must contain a digit');
    expect(passwordProblems('123456789012345')).toContain('must contain a letter');
    expect(passwordProblems('Password12345')).toContain('is too common');
    expect(passwordProblems('ravi.kumar-2026', { username: 'ravi.kumar' })).toContain('must not contain your username or email');
    expect(passwordProblems('xx-jdoe-2026-yy', { email: 'jdoe@example.com' })).toContain('must not contain your username or email');
  });
  it('hashes with Argon2id and verifies', async () => {
    const h = await hashPassword('Harbor-Lantern-2026');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(needsRehash(h)).toBe(false);
    expect(await verifyPassword(h, 'Harbor-Lantern-2026')).toBe(true);
    expect(await verifyPassword(h, 'harbor-lantern-2026')).toBe(false);
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
  });
});

describe('environment validation', () => {
  it('accepts a complete configuration with defaults', () => {
    const env = parseEnv(validEnv);
    expect(env.PORT).toBe(4000);
    expect(env.DB_PORT).toBe(3306);
    expect(env.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
  });
  it('rejects missing secrets without echoing values', () => {
    const { JWT_ACCESS_SECRET: _omit, ...rest } = validEnv;
    try {
      parseEnv({ ...rest, DB_PASSWORD: 'super-secret-value' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain('JWT_ACCESS_SECRET');
      expect((err as Error).message).not.toContain('super-secret-value');
    }
  });
  it('requires https Microsoft Graph endpoints in production', () => {
    const prod = { ...validEnv, NODE_ENV: 'production', NEXTICKET_SETUP_TOKEN: 'x'.repeat(32) };
    expect(parseEnv(prod).GRAPH_API_URL).toBe('https://graph.microsoft.com/v1.0');
    expect(() => parseEnv({ ...prod, GRAPH_API_URL: 'http://graph.example/v1.0' })).toThrow(/GRAPH_API_URL: must use https/);
    expect(() => parseEnv({ ...prod, GRAPH_LOGIN_URL: 'http://login.example' })).toThrow(/GRAPH_LOGIN_URL/);
    expect(parseEnv({ ...validEnv, GRAPH_API_URL: 'http://127.0.0.1:9/v1.0/' }).GRAPH_API_URL).toBe('http://127.0.0.1:9/v1.0');
  });

  it('requires a setup token in production', () => {
    expect(() => parseEnv({ ...validEnv, NODE_ENV: 'production' })).toThrow(/NEXTICKET_SETUP_TOKEN/);
    expect(parseEnv({ ...validEnv, NODE_ENV: 'production', NEXTICKET_SETUP_TOKEN: 'x'.repeat(32) }).NODE_ENV).toBe('production');
  });
  it('rejects a short encryption key and unsafe database names', () => {
    expect(() => parseEnv({ ...validEnv, NEXTICKET_ENCRYPTION_KEY: 'c2hvcnQ=' })).toThrow(ConfigError);
    expect(() => parseEnv({ ...validEnv, DB_NAME: 'nex;DROP' })).toThrow(ConfigError);
  });
});

// --- Phase 3: ticket rules (pure functions) -------------------------------------------------

function authFor(role: RoleCode, userId = 10, extra: PermissionCode[] = []): AuthContext {
  return {
    userId, familyId: 'f', username: 'u', fullName: 'U', email: 'u@example.invalid', isProtected: false,
    mustChangePassword: false, roles: [role], permissions: new Set([...DEFAULT_ROLE_PERMISSIONS[role], ...extra]),
  };
}
const ticket = (over: Record<string, unknown> = {}) =>
  ({ status: 'OPEN', assigned_to: null, requester_user_id: 99, completed_at: null, ...over }) as unknown as RowDataPacket;

describe('automatic categorisation', () => {
  const rules = [
    { code: 'VPN', keywords: ['vpn', 'remote access'] },
    { code: 'CRM', keywords: ['crm'] },
    { code: 'HARDWARE', keywords: ['laptop'] },
  ];
  it('matches whole words and phrases, first rule wins', () => {
    expect(categorize('VPN down on my laptop', rules)).toBe('VPN');
    expect(categorize('Need REMOTE   access please', rules)).toBe('VPN');
    expect(categorize('Laptop screen flickers', rules)).toBe('HARDWARE');
    expect(categorize('crm: leads missing', rules)).toBe('CRM');
  });
  it('does not match inside other words', () => {
    expect(categorize('vpnclient update', rules)).toBeNull();
    expect(categorize('Our scrumboard is slow', rules)).toBeNull();
    expect(categorize('', rules)).toBeNull();
  });
  it('treats regex characters in keywords literally', () => {
    expect(categorize('C++ build fails', [{ code: 'SOFTWARE', keywords: ['c++'] }])).toBe('SOFTWARE');
    expect(categorize('cxx build fails', [{ code: 'SOFTWARE', keywords: ['c.+'] }])).toBeNull();
  });
});

describe('ticket visibility', () => {
  it('admins and engineers see everything, users only their own', () => {
    expect(visibilityPredicate(authFor('SUPER_ADMIN')).sql).toBe('1=1');
    expect(visibilityPredicate(authFor('IT_ENGINEER')).sql).toBe('1=1');
    const u = visibilityPredicate(authFor('NORMAL_USER', 7));
    expect(u).toEqual({ sql: '(t.requester_user_id = ?)', params: [7] });
    expect(canSeeTicket(authFor('NORMAL_USER', 7), { assigned_to: null, requester_user_id: 7 })).toBe(true);
    expect(canSeeTicket(authFor('NORMAL_USER', 7), { assigned_to: 7, requester_user_id: 8 })).toBe(false);
  });
  it('no view permission means no tickets', () => {
    const none = { ...authFor('NORMAL_USER'), permissions: new Set<PermissionCode>() };
    expect(visibilityPredicate(none).sql).toBe('1=0');
    expect(canSeeTicket(none, { assigned_to: 10, requester_user_id: 10 })).toBe(false);
  });
});

describe('status change rules', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  const rule = (auth: AuthContext, t: RowDataPacket, target: Parameters<typeof statusChangeProblem>[0]['target']) =>
    statusChangeProblem({ auth, ticket: t, target, requesterReopenDays: 7, now });

  it('rejects transitions the lifecycle does not allow', () => {
    expect(rule(authFor('SUPER_ADMIN'), ticket({ status: 'COMPLETED' }), 'IN_PROGRESS')?.code).toBe('INVALID_TRANSITION');
    expect(rule(authFor('SUPER_ADMIN'), ticket({ status: 'OPEN' }), 'REOPENED')?.code).toBe('INVALID_TRANSITION');
    expect(rule(authFor('SUPER_ADMIN'), ticket({ status: 'OPEN' }), 'OPEN')?.status).toBe(409);
  });
  it('engineers work unassigned tickets and their own, not other engineers\'', () => {
    const eng = authFor('IT_ENGINEER', 10);
    expect(rule(eng, ticket(), 'IN_PROGRESS')).toBeNull();
    expect(rule(eng, ticket({ assigned_to: 10 }), 'COMPLETED')).toBeNull();
    expect(rule(eng, ticket({ assigned_to: 11 }), 'IN_PROGRESS')?.status).toBe(403);
    expect(rule(authFor('SUPER_ADMIN', 1), ticket({ assigned_to: 11 }), 'IN_PROGRESS')).toBeNull();
  });
  it('normal users can only reopen their own ticket within the window', () => {
    const user = authFor('NORMAL_USER', 99);
    expect(rule(user, ticket(), 'IN_PROGRESS')?.status).toBe(403);
    const recent = ticket({ status: 'COMPLETED', completed_at: new Date(now.getTime() - 2 * 86_400_000) });
    expect(rule(user, recent, 'REOPENED')).toBeNull();
    const old = ticket({ status: 'COMPLETED', completed_at: new Date(now.getTime() - 8 * 86_400_000) });
    expect(rule(user, old, 'REOPENED')?.status).toBe(409);
    expect(rule(authFor('NORMAL_USER', 5), recent, 'REOPENED')?.status).toBe(403);
    expect(rule(authFor('IT_ENGINEER'), old, 'REOPENED')).toBeNull();
  });
  it('allowedActions mirrors the rules', () => {
    const a = allowedActions(authFor('NORMAL_USER', 99), ticket({ status: 'WAITING_FOR_RESPONSE' }), 7, now);
    expect(a).toMatchObject({ edit: false, assign: false, statusChanges: [], addInformation: true, addInternalNote: false, viewHistory: true });
    const e = allowedActions(authFor('IT_ENGINEER', 10), ticket({ assigned_to: 10 }), 7, now);
    expect(e).toMatchObject({ edit: true, assign: false, transfer: true, addInternalNote: true, addInformation: false });
    expect(e.statusChanges).toEqual(['IN_PROGRESS', 'WAITING_FOR_RESPONSE', 'COMPLETED']);
  });
});

describe('ticket helpers', () => {
  it('computes resolution minutes', () => {
    expect(resolutionMinutes(new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T02:30:20Z'))).toBe(150);
  });
  it('builds safe FULLTEXT terms', () => {
    expect(fulltextTerms('printer +jam -"tray" (2)')).toBe('+printer* +jam* +tray*');
    expect(fulltextTerms('a b')).toBeNull();
    expect(fulltextTerms('>@~*')).toBeNull();
  });
  it('escapes LIKE wildcards', () => {
    expect(likeContains('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });
  it('parses IST calendar dates and rejects impossible ones', () => {
    expect(istDate.parse('2026-04-01').toISOString()).toBe('2026-03-31T18:30:00.000Z');
    expect(istDate.safeParse('2026-02-31').success).toBe(false);
    expect(istDate.safeParse('01-04-2026').success).toBe(false);
  });
});

// --- Phase 4: secrets, filters, Graph mapping -----------------------------------------------

describe('secret box (AES-256-GCM)', () => {
  const box = new SecretBox(rb(32).toString('base64'));
  it('round-trips and never stores plaintext', () => {
    const enc = box.encrypt('s3cr3t-value', 'mailbox.client_secret');
    expect(enc.includes(Buffer.from('s3cr3t-value'))).toBe(false);
    expect(box.decrypt(enc, 'mailbox.client_secret')).toBe('s3cr3t-value');
    expect(box.encrypt('same', 'p').equals(box.encrypt('same', 'p'))).toBe(false); // random IV
  });
  it('rejects tampering, the wrong purpose and the wrong key', () => {
    const enc = box.encrypt('value', 'mailbox.client_secret');
    const tampered = Buffer.from(enc);
    tampered[tampered.length - 1]! ^= 1;
    expect(() => box.decrypt(tampered, 'mailbox.client_secret')).toThrow();
    expect(() => box.decrypt(enc, 'mailbox.refresh_token')).toThrow();
    expect(() => new SecretBox(rb(32).toString('base64')).decrypt(enc, 'mailbox.client_secret')).toThrow();
    expect(() => new SecretBox(rb(16).toString('base64'))).toThrow();
  });
});

describe('email filter rules', () => {
  const rule = (id: number, ruleType: FilterRule['ruleType'], pattern: string, action: FilterRule['action'] = 'EXCLUDE'): FilterRule =>
    ({ id, ruleType, pattern, action, description: null });
  const rules = [
    rule(1, 'SENDER_CONTAINS', 'noreply'),
    rule(2, 'SENDER_DOMAIN', 'spam.example'),
    rule(3, 'SUBJECT_CONTAINS', 'Out of Office'),
    rule(4, 'HEADER_PRESENT', 'List-Unsubscribe'),
    rule(5, 'SUBJECT_REGEX', '^\\[ALERT\\]'),
    rule(6, 'SENDER_EMAIL', 'noreply@monitoring.example', 'INCLUDE'),
  ];
  const own = new Set(['helpdesk@example.invalid']);
  const h = (o: Record<string, string> = {}) => new Map(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
  const v = (from: string | null, subject = 'Help', headers = h()) => evaluateFilters({ senderEmail: from, subject, headers }, rules, own);

  it('accepts ordinary support mail', () => {
    expect(v('alice@example.invalid', 'Printer broken')).toEqual({ accept: true, reason: null, ruleId: null });
  });
  it('applies exclude rules by sender, domain (incl. subdomains), subject, header and regex', () => {
    expect(v('NoReply@vendor.example').ruleId).toBe(1);
    expect(v('x@mail.spam.example').ruleId).toBe(2);
    expect(v('x@notspam.example').accept).toBe(true);
    expect(v('a@example.invalid', 'out of office: back Monday').ruleId).toBe(3);
    expect(v('a@example.invalid', 'News', h({ 'List-Unsubscribe': '<mailto:x>' })).ruleId).toBe(4);
    expect(v('a@example.invalid', '[ALERT] disk').ruleId).toBe(5);
  });
  it('lets INCLUDE rules override exclusions and built-in detection, but never loops', () => {
    expect(v('noreply@monitoring.example', 'Disk full', h({ 'Auto-Submitted': 'auto-generated' }))).toMatchObject({ accept: true, ruleId: 6 });
    expect(v('helpdesk@example.invalid').accept).toBe(false);
    expect(v(null).reason).toBe('No sender address');
  });
  it('detects automated, bulk and spam mail from headers', () => {
    expect(v('a@example.invalid', 'x', h({ 'Auto-Submitted': 'auto-replied' })).reason).toMatch(/Auto-Submitted/);
    expect(v('a@example.invalid', 'x', h({ 'Auto-Submitted': 'no' })).accept).toBe(true);
    expect(v('a@example.invalid', 'x', h({ Precedence: 'bulk' })).reason).toMatch(/bulk/);
    expect(v('a@example.invalid', 'x', h({ 'X-MS-Exchange-Organization-SCL': '6' })).reason).toMatch(/Spam/);
    expect(v('a@example.invalid', 'x', h({ 'X-MS-Exchange-Organization-SCL': '1' })).accept).toBe(true);
  });
  it('rejects dangerous or invalid regular expressions', () => {
    for (const bad of ['(a+)+$', '(\\w*)*x', '(a|aa)+', '(x|y){2,}', '(a)\\1', '(?=a)', '[', 'a*b*c*d*e*']) {
      expect(regexProblem(bad), bad).not.toBeNull();
    }
    for (const ok of ['^\\[ALERT\\]', 'invoice\\s+#\\d+', '(re|fwd):', '(urgent)+', '[a-z]+ down']) {
      expect(regexProblem(ok), ok).toBeNull();
    }
  });
  it('a pathological subject against an accepted regex stays fast', () => {
    const slow = rule(9, 'SUBJECT_REGEX', '\\s*\\s*\\s*x');
    const t = Date.now();
    evaluateFilters({ senderEmail: 'a@b.example', subject: ' '.repeat(5000), headers: null }, [slow], own);
    expect(Date.now() - t).toBeLessThan(500);
    // Even a classic catastrophic pattern is cut off (as "no match") instead of hanging.
    const t2 = Date.now();
    expect(safeRegexTest(/(a+)+$/, `${'a'.repeat(40)}!`)).toBe(false);
    expect(Date.now() - t2).toBeLessThan(500);
    expect(safeRegexTest(/^\[ALERT\]/iu, '[alert] disk')).toBe(true);
  });
});

describe('Graph client', () => {
  it('maps Graph messages, preferring from over sender', () => {
    const m = mapMessage({
      id: 'X', internetMessageId: '<a@b>', subject: 'S', importance: 'high', categories: ['Red'],
      from: { emailAddress: { name: ' Alice ', address: 'Alice@Example.invalid ' } },
      sender: { emailAddress: { address: 'delegate@example.invalid' } },
      toRecipients: [{ emailAddress: { address: 'Desk@example.invalid' } }, { emailAddress: {} }],
      receivedDateTime: '2026-12-01T10:00:00Z', hasAttachments: true, isRead: false,
    });
    expect(m).toMatchObject({ from: { name: 'Alice', address: 'alice@example.invalid' }, importance: 'HIGH', categories: ['Red'], hasAttachments: true });
    expect(m.to).toEqual([{ name: null, address: 'desk@example.invalid' }]);
    expect(m.receivedAt.toISOString()).toBe('2026-12-01T10:00:00.000Z');
  });
  it('validates tenant and client ids before building URLs, and never follows links off Graph', async () => {
    const calls: string[] = [];
    const g = new GraphClient({
      apiUrl: 'https://graph.microsoft.com/v1.0', loginUrl: 'https://login.microsoftonline.com',
      fetch: (async (u: string) => { calls.push(u); return new Response('{}', { status: 500 }); }) as unknown as typeof fetch,
      sleep: async () => {}, maxRetries: 0,
    });
    await expect(g.getToken({ tenantId: '../evil', clientId: 'x', clientSecret: 's' })).rejects.toThrow(/not valid/);
    const creds = { tenantId: 'contoso.onmicrosoft.com', clientId: '11111111-2222-4333-8444-555555555555', clientSecret: 's' };
    await expect(g.deltaPage(creds, 'https://evil.example/v1.0/users/x')).rejects.toThrow(/outside Microsoft Graph/);
    await expect(g.deltaPage(creds, 'https://graph.microsoft.com.evil.example/v1.0/x')).rejects.toThrow(/outside Microsoft Graph/);
    expect(calls).toEqual([]);
  });
});

// --- Phase 5: email content, threading helpers, attachment storage ----------------------------

describe('email HTML to text', () => {
  it('keeps readable structure and drops scripts, styles, comments and head', () => {
    const html = `<html><head><title>T</title><style>p{color:red}</style></head><body>
      <!-- tracking --><p>Hello&nbsp;team,</p><div>My <b>laptop</b> won&#39;t boot &amp; shows <i>&lt;error 0x7B&gt;</i>.</div>
      <ul><li>Tried restart</li><li>Tried &#x2014; safe mode</li></ul><script>alert(1)</script>
      <table><tr><td>Asset</td><td>LT-042</td></tr></table><img src="x" alt="screenshot"><br>Thanks</body></html>`;
    expect(htmlToText(html)).toBe(
      "Hello team,\nMy laptop won't boot & shows <error 0x7B>.\n- Tried restart\n- Tried — safe mode\nAsset LT-042\n[screenshot]\nThanks",
    );
  });
  it('handles broken markup and decodes only valid entities', () => {
    expect(htmlToText('a<script>never closed')).toBe('a');
    expect(htmlToText('a <b unterminated')).toBe('a');
    expect(htmlToText('x<!-- open comment')).toBe('x');
    expect(decodeEntities('&#0; &#xD800; &#1114112; &bogus; &amp;')).toBe('   &bogus; &');
    expect(htmlToText('<p>One</p>\n\n   <p>Two<br><br>Three</p>')).toBe('One\nTwo\n\nThree');
  });
  it('runs in linear time on hostile input', () => {
    const t = Date.now();
    htmlToText('<script'.repeat(200_000));
    htmlToText('<a '.repeat(300_000));
    htmlToText('<!--'.repeat(300_000));
    htmlToText(`${'&amp'.repeat(300_000)}`);
    expect(Date.now() - t).toBeLessThan(2000);
  });
  it('strips quoted history from replies', () => {
    expect(stripQuotedReply('Still broken.\n\nOn Mon, 1 Dec 2026 at 10:00, Desk <d@x.invalid> wrote:\n> old text')).toBe('Still broken.');
    expect(stripQuotedReply('Fixed, thanks\n-----Original Message-----\nFrom: Desk')).toBe('Fixed, thanks');
    expect(stripQuotedReply('See below\nFrom: IT Desk\nSent: Monday\nTo: me\nold')).toBe('See below');
    expect(stripQuotedReply('new line\n> quoted\nmore new')).toBe('new line\nmore new');
  });
});

describe('threading helpers', () => {
  it('collects referenced Message-IDs, In-Reply-To first', () => {
    const h = new Map([['in-reply-to', '<b@x>'], ['references', '<a@x> <b@x>\r\n <c@x>']]);
    expect(referencedIds(h)).toEqual(['<b@x>', '<c@x>', '<a@x>']);
    expect(referencedIds(new Map())).toEqual([]);
  });
  it('finds a ticket number in a subject', () => {
    expect(subjectTicketNumber('RE: [TKT-2026-000123] Printer')).toBe('TKT-2026-000123');
    expect(subjectTicketNumber('re: tkt-2026-000123')).toBe('TKT-2026-000123');
    expect(subjectTicketNumber('XTKT-2026-000123')).toBeNull();
    expect(subjectTicketNumber('TKT-26-1')).toBeNull();
    expect(subjectTicketNumber(null)).toBeNull();
  });
});

describe('attachment storage', () => {
  it('sanitises file names', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName(String.raw`C:\Users\x\report.pdf`)).toBe('report.pdf');
    expect(safeFileName('a<b>c:"d|e?.txt')).toBe('a_b_c__d_e_.txt');
    expect(safeFileName('  ..hidden. ')).toBe('hidden');
    expect(safeFileName('')).toBe('attachment');
    const long = safeFileName(`${'x'.repeat(300)}.pdf`);
    expect(long).toHaveLength(255);
    expect(long.endsWith('.pdf')).toBe(true);
    expect(extensionOf('Invoice.PDF')).toBe('pdf');
    expect(extensionOf('archive.tar.gz')).toBe('gz');
    expect(extensionOf('README')).toBe('');
  });
  it('only resolves server-generated keys inside its root', () => {
    const store = new AttachmentStore('/var/lib/nexticket/storage');
    expect(() => store.resolve('../../etc/passwd')).toThrow();
    expect(() => store.resolve('attachments/2026/12/../../../x')).toThrow();
    expect(() => store.resolve('attachments/2026/12/0d8f1c3e-2b7a-4c1d-9e5f-1234567890ab')).not.toThrow();
  });
});

// --- Phase 6: outbound subjects, sanitiser, attachment policy --------------------------------

describe('outbound subjects', () => {
  const n = 'TKT-2026-000042';
  it('adds one RE/FW prefix and the ticket token', () => {
    expect(outboundSubject('REPLY', 'Printer jam', n)).toBe(`RE: [${n}] Printer jam`);
    expect(outboundSubject('REPLY_ALL', 'RE: Fw: re:  Printer   jam', n)).toBe(`RE: [${n}] Printer jam`);
    expect(outboundSubject('FORWARD', `RE: [${n}] Printer jam`, n)).toBe(`FW: [${n}] Printer jam`);
    expect(outboundSubject('NEW', 'Printer jam', n)).toBe(`[${n}] Printer jam`);
    expect(outboundSubject('NEW', `${n} already`, n)).toBe(`${n} already`);
  });
});

describe('email HTML sanitiser', () => {
  it('keeps formatting and safe images, drops active content', () => {
    const r = sanitizeEmailHtml(
      '<p style="color:#c00;background-image:url(https://x.example/a)">Hi</p><a href="JaVaScRiPt:alert(1)">x</a>' +
      '<img src="data:image/png;base64,iVBORw0KGgo="><img src="data:text/html;base64,PHNjcmlwdD4="><img src="//cdn.example/p.gif">' +
      '<svg><script>alert(1)</script></svg><math><mi xlink:href="javascript:alert(1)">m</mi></math><table><tr><td colspan="2" onclick="x()">c</td></tr></table>',
    );
    expect(r.html).toContain('<p style="color:#c00">Hi</p>');
    expect(r.html).not.toMatch(/javascript|url\(|<svg|<script|<math|onclick|data:text|cdn\.example/i);
    expect(r.html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(r.html).toContain('<td colspan="2">c</td>');
    expect(r.blockedRemoteImages).toBe(2);
  });
  it('turns typed text into escaped paragraphs', () => {
    expect(textToHtml('a <b>\nline 2\n\npara 2 & "q"')).toBe('<p>a &lt;b&gt;<br>line 2</p>\n<p>para 2 &amp; &quot;q&quot;</p>');
  });
});

describe('attachment policy', () => {
  const policy = { maxBytes: 1024, maxMb: 0.001, allowed: new Set(['pdf', 'png']) };
  it('checks size, extension and executable content', () => {
    expect(attachmentProblem(policy, 'a.pdf', 10)).toBeNull();
    expect(attachmentProblem(policy, 'a.PDF', 10)).toBeNull();
    expect(attachmentProblem(policy, 'a.pdf', 2048)).toMatch(/larger/);
    expect(attachmentProblem(policy, 'a.exe', 10)).toBe('.exe files are not allowed');
    expect(attachmentProblem(policy, 'noext', 10)).toBe('no file extension');
    expect(executableContent(Buffer.from('MZ\x90\x00'))).toBe(true);
    expect(executableContent(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))).toBe(true);
    expect(executableContent(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]))).toBe(true);
    expect(executableContent(Buffer.from('%PDF-1.7'))).toBe(false);
    expect(executableContent(Buffer.alloc(0))).toBe(false);
  });
});

// --- Phase 7: analytics date ranges ----------------------------------------------------------

describe('analytics date ranges (IST)', () => {
  // 20:00 UTC on 12 Dec is 01:30 on 13 Dec in India.
  const now = new Date('2026-12-12T20:00:00Z');
  it('uses the IST calendar day', () => {
    expect(istToday(now)).toBe('2026-12-13');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-01-01', -1)).toBe('2025-12-31');
  });
  it('resolves every preset to inclusive IST dates and UTC instants', () => {
    const r = (p: Parameters<typeof resolveRange>[0], c = {}) => {
      const x = resolveRange(p, c, now);
      return `${x.fromDate}..${x.toDate}/${x.days}`;
    };
    expect(r('today')).toBe('2026-12-13..2026-12-13/1');
    expect(r('yesterday')).toBe('2026-12-12..2026-12-12/1');
    expect(r('last7')).toBe('2026-12-07..2026-12-13/7');
    expect(r('last30')).toBe('2026-11-14..2026-12-13/30');
    expect(r('thisMonth')).toBe('2026-12-01..2026-12-13/13');
    expect(r('prevMonth')).toBe('2026-11-01..2026-11-30/30');
    expect(resolveRange('prevMonth', {}, new Date('2026-01-10T00:00:00Z')).fromDate).toBe('2025-12-01');
    const t = resolveRange('today', {}, now);
    expect(t.from.toISOString()).toBe('2026-12-12T18:30:00.000Z');
    expect(t.to.toISOString()).toBe('2026-12-13T18:30:00.000Z');
  });
  it('validates custom ranges', () => {
    expect(resolveRange('custom', { from: '2026-02-01', to: '2026-02-28' }, now).days).toBe(28);
    expect(() => resolveRange('custom', {}, now)).toThrow(/needs from and to/);
    expect(() => resolveRange('custom', { from: '2026-03-02', to: '2026-03-01' }, now)).toThrow(/on or before/);
    expect(() => resolveRange('custom', { from: '2025-01-01', to: '2026-03-01' }, now)).toThrow(/366/);
  });
  it('lists the last months ending at a date', () => {
    expect(monthsEnding('2026-02-15', 3)).toEqual(['2025-12', '2026-01', '2026-02']);
  });
});

describe('inbound sender authentication', () => {
  const h = (pairs: Record<string, string>) => new Map(Object.entries(pairs).map(([k, v]) => [k.toLowerCase(), v]));
  it('trusts Exchange-internal mail and DMARC/composite passes for the From domain only', () => {
    expect(senderVerified(h({ 'X-MS-Exchange-Organization-AuthAs': 'Internal' }), 'a@corp.example')).toBe(true);
    expect(senderVerified(h({ 'X-MS-Exchange-Organization-AuthAs': 'Anonymous' }), 'a@corp.example')).toBe(false);
    expect(senderVerified(h({ 'Authentication-Results': 'spf=pass; dmarc=pass action=none header.from=vendor.example' }), 'x@vendor.example')).toBe(true);
    expect(senderVerified(h({ 'Authentication-Results': 'dmarc=pass action=none header.from=vendor.example' }), 'x@mail.vendor.example')).toBe(true);
    expect(senderVerified(h({ 'Authentication-Results': 'dmarc=pass action=none header.from=attacker.example' }), 'ceo@corp.example')).toBe(false);
    expect(senderVerified(h({ 'Authentication-Results': 'dmarc=pass action=none header.from=evilvendor.example' }), 'x@vendor.example')).toBe(false);
    expect(senderVerified(h({ 'Authentication-Results': 'spf=none; dmarc=none; compauth=pass reason=105' }), 'x@small.example')).toBe(true);
    expect(senderVerified(h({ 'Authentication-Results': 'spf=fail; dmarc=fail; compauth=fail reason=000' }), 'x@small.example')).toBe(false);
    expect(senderVerified(new Map(), 'x@small.example')).toBe(false);
  });
});

describe('logs keep failed SQL out', () => {
  it('redacts the statement and values of database errors', () => {
    const lines: string[] = [];
    const log = createLogger('fatal', false, { write: (l: string) => void lines.push(l) });
    const err = Object.assign(new Error("Duplicate entry 'x' for key 'uq'"), { code: 'ER_DUP_ENTRY', sql: "INSERT INTO tickets SET requester_email = 'private@corp.example', body = 'my password is hunter2'", sqlMessage: "Duplicate entry 'private@corp.example'" });
    log.error({ err }, 'Could not record the email');
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/hunter2|private@corp\.example/);
    expect(lines[0]).toMatch(/ER_DUP_ENTRY/);
  });
});

describe('secrets from files (Docker secrets)', () => {
  it('reads NAME_FILE, trims one trailing newline, and refuses both or unreadable files', async () => {
    const { resolveFileSecrets } = await import('../src/config/env.js');
    const files: Record<string, string> = { '/run/secrets/db': 'p@ss word\n', '/run/secrets/key': 'abc\r\n' };
    const read = (p: string) => {
      if (!(p in files)) throw new Error('ENOENT');
      return files[p]!;
    };
    expect(resolveFileSecrets({ DB_PASSWORD_FILE: '/run/secrets/db', NEXTICKET_ENCRYPTION_KEY_FILE: '/run/secrets/key' }, read))
      .toMatchObject({ DB_PASSWORD: 'p@ss word', NEXTICKET_ENCRYPTION_KEY: 'abc' });
    expect(() => resolveFileSecrets({ DB_PASSWORD: 'x', DB_PASSWORD_FILE: '/run/secrets/db' }, read)).toThrow(/either DB_PASSWORD or DB_PASSWORD_FILE/);
    expect(() => resolveFileSecrets({ JWT_ACCESS_SECRET_FILE: '/nope' }, read)).toThrow(/JWT_ACCESS_SECRET_FILE: cannot read/);
    // The error never contains the value.
    try {
      resolveFileSecrets({ DB_PASSWORD: 'super-secret-value', DB_PASSWORD_FILE: '/run/secrets/db' }, read);
    } catch (e) {
      expect(String(e)).not.toMatch(/super-secret-value|p@ss/);
    }
  });
});

describe('report PDF scripts', () => {
  it('splits text into runs by script, keeping spaces and joiners in their run', async () => {
    const { splitRuns, hasIndicScript, scriptOf } = await import('../src/reports/script-fonts.js');
    expect(hasIndicScript('Printer offline')).toBe(false);
    expect(hasIndicScript('அருண் குமார்')).toBe(true);
    expect(splitRuns('அருண் குமார் (EMP-204)')).toEqual([{ text: 'அருண் குமார் ', script: 'Tamil' }, { text: '(EMP-204)', script: null }]);
    expect(splitRuns('Ravi रवि')).toEqual([{ text: 'Ravi ', script: null }, { text: 'रवि', script: 'Devanagari' }]);
    expect(splitRuns('क्‍ष')).toEqual([{ text: 'क्‍ष', script: 'Devanagari' }]); // ZWJ stays inside
    expect(['ಕ', 'മ', 'ગ', 'ਗ', 'ক', 'త'].map(scriptOf)).toEqual(['Kannada', 'Malayalam', 'Gujarati', 'Gurmukhi', 'Bengali', 'Telugu']);
  });
});
