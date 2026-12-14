import type { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { DISPLAY_TIMEZONE, formatTicketNumber } from '@nexticket/shared';

/** Calendar year of an instant in the display timezone (a ticket at 23:30 UTC on 31 Dec is next year in IST). */
export function ticketYear(at: Date, timeZone: string = DISPLAY_TIMEZONE): number {
  const year = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(at);
  return Number(year);
}

/**
 * Allocates the next ticket number for the year. MUST run on a connection that is inside
 * the ticket-creation transaction: the UPDATE takes a row lock on the year that is held
 * until commit, so concurrent creators serialise and a rolled-back ticket releases its
 * number (no gaps, no duplicates).
 */
export async function allocateTicketNumber(conn: PoolConnection, at: Date): Promise<string> {
  const year = ticketYear(at);
  // One statement that takes the row's exclusive lock straight away. (INSERT IGNORE followed
  // by UPDATE deadlocks under concurrency: every transaction holds a shared lock from the
  // duplicate-key check and then waits for the others to release it before upgrading.)
  const [upsert] = await conn.query<ResultSetHeader>(
    `INSERT INTO ticket_sequences (seq_year, last_number) VALUES (?, 1)
     ON DUPLICATE KEY UPDATE last_number = last_number + 1`,
    [year],
  );
  if (upsert.affectedRows < 1) throw new Error(`Could not advance ticket sequence for ${year}`);
  // Reads our own uncommitted value; the row stays locked until the transaction ends.
  const [rows] = await conn.query<RowDataPacket[]>(
    'SELECT last_number FROM ticket_sequences WHERE seq_year = ?',
    [year],
  );
  return formatTicketNumber(year, Number(rows[0]!.last_number));
}
