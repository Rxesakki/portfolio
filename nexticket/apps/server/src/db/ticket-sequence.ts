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
  await conn.query('INSERT IGNORE INTO ticket_sequences (seq_year, last_value) VALUES (?, 0)', [year]);
  const [upd] = await conn.query<ResultSetHeader>(
    'UPDATE ticket_sequences SET last_value = last_value + 1 WHERE seq_year = ?',
    [year],
  );
  if (upd.affectedRows !== 1) throw new Error(`Ticket sequence row for ${year} missing`);
  const [rows] = await conn.query<RowDataPacket[]>(
    'SELECT last_value FROM ticket_sequences WHERE seq_year = ?',
    [year],
  );
  return formatTicketNumber(year, Number(rows[0]!.last_value));
}
