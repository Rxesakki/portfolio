import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { pino } from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ROLE_PERMISSIONS, PERMISSIONS, TICKET_STATUSES } from '@nexticket/shared';
import { createApp } from '../src/app.js';
import { migrateUp, migrationStatus, MigrationError } from '../src/db/migrator.js';
import { createPool, withTransaction } from '../src/db/pool.js';
import { allocateTicketNumber } from '../src/db/ticket-sequence.js';
import { createTestDatabase, MIGRATIONS_DIR } from './helpers/db.js';

const REQUIRED_TABLES = [
  'users', 'roles', 'permissions', 'role_permissions', 'user_roles', 'departments',
  'engineer_profiles', 'tickets', 'ticket_messages', 'ticket_attachments', 'ticket_notes',
  'ticket_history', 'ticket_categories', 'ticket_priorities', 'ticket_sla', 'mailboxes',
  'email_sync_logs', 'user_sessions', 'login_history', 'password_reset_tokens',
  'application_settings', 'report_schedules', 'report_history', 'report_recipients',
  'notifications', 'audit_logs',
];

let db: Awaited<ReturnType<typeof createTestDatabase>>;
let pool: Pool;

async function lookupId(table: string, code: string): Promise<number> {
  const [rows] = await pool.query<RowDataPacket[]>(`SELECT id FROM ${table} WHERE code = ?`, [code]);
  return Number(rows[0]!.id);
}

async function insertTicket(overrides: Record<string, unknown> = {}): Promise<number> {
  const priority = await lookupId('ticket_priorities', 'MEDIUM');
  const category = await lookupId('ticket_categories', 'OTHER');
  return withTransaction(pool, async (conn) => {
    const number = await allocateTicketNumber(conn, new Date());
    const row = {
      ticket_number: number,
      title: 'Schema test ticket',
      priority_id: priority,
      category_id: category,
      source: 'MANUAL',
      requester_name: 'Schema Test',
      requester_email: 'schema.test@example.invalid',
      ...overrides,
    };
    const [res] = await conn.query('INSERT INTO tickets SET ?', [row]);
    return (res as { insertId: number }).insertId;
  });
}

beforeAll(async () => {
  db = await createTestDatabase('schema');
  const result = await migrateUp(db, MIGRATIONS_DIR);
  expect(result.applied.length).toBeGreaterThanOrEqual(8);
  pool = createPool(db);
});

afterAll(async () => {
  await pool?.end();
  await db?.drop();
});

describe('migrations', () => {
  it('creates every required table', async () => {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?',
      [db.DB_NAME],
    );
    const tables = new Set(rows.map((r) => r.t as string));
    for (const t of REQUIRED_TABLES) expect(tables.has(t), t).toBe(true);
  });

  it('uses InnoDB + utf8mb4 everywhere', async () => {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT table_name AS t, engine, table_collation AS c FROM information_schema.tables
       WHERE table_schema = ? AND table_type = 'BASE TABLE'`,
      [db.DB_NAME],
    );
    for (const r of rows) {
      expect(r.ENGINE ?? r.engine, r.t).toBe('InnoDB');
      expect(String(r.c), r.t).toMatch(/^utf8mb4/);
    }
  });

  it('is idempotent on re-run', async () => {
    const again = await migrateUp(db, MIGRATIONS_DIR);
    expect(again.applied).toEqual([]);
    const status = await migrationStatus(db, MIGRATIONS_DIR);
    expect(status.pending).toEqual([]);
    expect(status.checksumMismatches).toEqual([]);
  });

  it('refuses to run when an applied migration was edited', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'nexticket-mig-'));
    try {
      await cp(MIGRATIONS_DIR, tmp, { recursive: true });
      await writeFile(path.join(tmp, '001_identity_and_access.sql'), '-- tampered\nSELECT 1;');
      await expect(migrateUp(db, tmp)).rejects.toBeInstanceOf(MigrationError);
      const status = await migrationStatus(db, tmp);
      expect(status.checksumMismatches.map((m) => m.version)).toEqual([1]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('keeps the ticket status ENUM in sync with the shared enum', async () => {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT column_type AS ct FROM information_schema.columns
       WHERE table_schema = ? AND table_name = 'tickets' AND column_name = 'status'`,
      [db.DB_NAME],
    );
    expect(rows[0]!.ct).toBe(`enum(${TICKET_STATUSES.map((s) => `'${s}'`).join(',')})`);
  });
});

describe('reference data', () => {
  it('seeds exactly the shared permission catalogue', async () => {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT code FROM permissions ORDER BY code');
    expect(rows.map((r) => r.code).sort()).toEqual(Object.keys(PERMISSIONS).sort());
  });

  it('grants each role exactly its default permissions', async () => {
    for (const [role, perms] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      const [rows] = await pool.query<RowDataPacket[]>(
        `SELECT p.code FROM role_permissions rp
         JOIN roles r ON r.id = rp.role_id JOIN permissions p ON p.id = rp.permission_id
         WHERE r.code = ?`,
        [role],
      );
      expect(rows.map((r) => r.code).sort(), role).toEqual([...perms].sort());
    }
  });

  it('seeds the twelve categories, four priorities and their SLA targets', async () => {
    const [cats] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM ticket_categories');
    expect(Number(cats[0]!.n)).toBe(12);
    const [sla] = await pool.query<RowDataPacket[]>(
      `SELECT p.code, s.first_response_minutes AS fr FROM sla_policies s
       JOIN ticket_priorities p ON p.id = s.priority_id ORDER BY p.level`,
    );
    expect(sla.map((r) => [r.code, Number(r.fr)])).toEqual([
      ['CRITICAL', 60], ['HIGH', 240], ['MEDIUM', 480], ['LOW', 1440],
    ]);
    const [def] = await pool.query<RowDataPacket[]>('SELECT code FROM ticket_priorities WHERE is_default = 1');
    expect(def.map((r) => r.code)).toEqual(['MEDIUM']);
  });

  it('seeds no people and leaves setup pending', async () => {
    const [users] = await pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM users');
    expect(Number(users[0]!.n)).toBe(0);
    const [s] = await pool.query<RowDataPacket[]>(
      "SELECT setting_value AS v FROM application_settings WHERE setting_key = 'system.setup_completed'",
    );
    expect(s[0]!.v).toBe(false);
  });

  it('seeds a disabled monthly report schedule with the default templates', async () => {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT * FROM report_schedules');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.is_enabled).toBe(0);
    expect(rows[0]!.day_of_month).toBe(1);
    expect(rows[0]!.time_of_day).toBe('09:00:00');
    expect(rows[0]!.timezone).toBe('Asia/Kolkata');
    expect(rows[0]!.subject_template).toBe('Monthly IT Support Ticket Report - [Month] [Year]');
    expect(rows[0]!.body_template).toContain('Dear Team,\n\nPlease find attached');
  });
});

describe('integrity constraints', () => {
  it('runs sessions in UTC', async () => {
    const [rows] = await pool.query<RowDataPacket[]>('SELECT @@session.time_zone AS tz, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), NOW()) AS d');
    expect(rows[0]!.tz).toBe('+00:00');
    expect(Number(rows[0]!.d)).toBe(0);
  });

  it('enforces foreign keys', async () => {
    await expect(
      pool.query("INSERT INTO user_roles (user_id, role_id) VALUES (999999, 1)"),
    ).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
  });

  it('rejects duplicate user emails and usernames', async () => {
    await pool.query("INSERT INTO users (full_name, email, username) VALUES ('A', 'dup@example.invalid', 'dup1')");
    await expect(
      pool.query("INSERT INTO users (full_name, email, username) VALUES ('B', 'dup@example.invalid', 'dup2')"),
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    await expect(
      pool.query("INSERT INTO users (full_name, email, username) VALUES ('C', 'other@example.invalid', 'dup1')"),
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('prevents the same email from being ingested twice', async () => {
    const [mb] = await pool.query(
      "INSERT INTO mailboxes (display_name, email_address) VALUES ('Support', 'support@example.invalid')",
    );
    const mailboxId = (mb as { insertId: number }).insertId;
    const base = { mailbox_id: mailboxId, received_at: new Date(), internet_message_id: '<abc@example.invalid>' };
    await pool.query('INSERT INTO inbound_emails SET ?', [
      { ...base, provider_message_id: 'graph-1' },
    ]);
    // Same Graph id in the same mailbox
    await expect(
      pool.query('INSERT INTO inbound_emails SET ?', [{ ...base, provider_message_id: 'graph-1', internet_message_id: '<x@y>' }]),
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    // Same Internet-Message-ID arriving under a different provider id
    await expect(
      pool.query('INSERT INTO inbound_emails SET ?', [
        { ...base, provider_message_id: 'graph-2' },
      ]),
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('requires completed_at for COMPLETED tickets', async () => {
    const id = await insertTicket();
    await expect(pool.query("UPDATE tickets SET status = 'COMPLETED' WHERE id = ?", [id])).rejects.toMatchObject({
      code: 'ER_CHECK_CONSTRAINT_VIOLATED',
    });
    await pool.query("UPDATE tickets SET status = 'COMPLETED', completed_at = UTC_TIMESTAMP(3) WHERE id = ?", [id]);
  });

  it('refuses to mark an outbound email as sent without approval', async () => {
    const ticketId = await insertTicket();
    await expect(
      pool.query(
        "INSERT INTO ticket_messages (ticket_id, direction, message_type, send_status) VALUES (?, 'OUTBOUND', 'REPLY', 'SENT')",
        [ticketId],
      ),
    ).rejects.toMatchObject({ code: 'ER_CHECK_CONSTRAINT_VIOLATED' });
    await pool.query(
      "INSERT INTO ticket_messages (ticket_id, direction, message_type, send_status, approved_at) VALUES (?, 'OUTBOUND', 'REPLY', 'SENT', UTC_TIMESTAMP(3))",
      [ticketId],
    );
  });

  it('prevents duplicate scheduled report runs for the same month', async () => {
    const row = {
      report_period: '2026-11',
      period_start: new Date('2026-10-31T18:30:00Z'),
      period_end: new Date('2026-11-30T18:30:00Z'),
      dedupe_key: '1:2026-11',
      trigger_type: 'SCHEDULED',
    };
    await pool.query('INSERT INTO report_history SET ?', [row]);
    await expect(pool.query('INSERT INTO report_history SET ?', [row])).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    // Manual runs carry no dedupe key and may repeat
    await pool.query('INSERT INTO report_history SET ?', [{ ...row, dedupe_key: null, trigger_type: 'MANUAL' }]);
    await pool.query('INSERT INTO report_history SET ?', [{ ...row, dedupe_key: null, trigger_type: 'MANUAL' }]);
    await expect(
      pool.query('INSERT INTO report_history SET ?', [{ ...row, dedupe_key: null, report_period: '2026-13' }]),
    ).rejects.toMatchObject({ code: 'ER_CHECK_CONSTRAINT_VIOLATED' });
  });
});

describe('ticket numbering', () => {
  it('allocates unique, consecutive numbers under concurrency', async () => {
    const year = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', year: 'numeric' }).format(new Date());
    const [before] = await pool.query<RowDataPacket[]>('SELECT last_number FROM ticket_sequences WHERE seq_year = ?', [year]);
    const start = Number(before[0]?.last_number ?? 0);

    const ids = await Promise.all(Array.from({ length: 40 }, () => insertTicket()));
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT ticket_number FROM tickets WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids,
    );
    const numbers = rows.map((r) => r.ticket_number as string);
    expect(new Set(numbers).size).toBe(40);
    const seqs = numbers.map((n) => Number(n.split('-')[2])).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 40 }, (_, i) => start + i + 1));
    for (const n of numbers) expect(n).toMatch(new RegExp(`^TKT-${year}-\\d{6}$`));
  });

  it('releases the number when ticket creation rolls back', async () => {
    const year = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', year: 'numeric' }).format(new Date());
    const read = async () => {
      const [r] = await pool.query<RowDataPacket[]>('SELECT last_number FROM ticket_sequences WHERE seq_year = ?', [year]);
      return Number(r[0]!.last_number);
    };
    const before = await read();
    await expect(
      withTransaction(pool, async (conn) => {
        await allocateTicketNumber(conn, new Date());
        throw new Error('simulated failure after numbering');
      }),
    ).rejects.toThrow('simulated failure');
    expect(await read()).toBe(before);
  });
});

describe('health endpoints', () => {
  it('reports ready with the schema version', async () => {
    const app = createApp({
      env: { CORS_ORIGINS: '', TRUST_PROXY_HOPS: 0, NODE_ENV: 'test' },
      pool,
      logger: pino({ level: 'silent' }),
      version: 'test',
    });
    const live = await request(app).get('/api/health/live');
    expect(live.status).toBe(200);
    const ready = await request(app).get('/api/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('ready');
    expect(ready.body.schemaVersion).toBeGreaterThanOrEqual(8);
    expect(ready.headers['x-request-id']).toBeTruthy();
    expect(ready.headers['x-powered-by']).toBeUndefined();
    const missing = await request(app).get('/api/tickets');
    expect(missing.status).toBe(404);
  });
});
