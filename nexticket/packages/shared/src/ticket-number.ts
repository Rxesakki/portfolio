/** Ticket ID format: TKT-2026-000001 (year + 6-digit per-year sequence). */
export const TICKET_NUMBER_PATTERN = /^TKT-(\d{4})-(\d{6,})$/;

export function formatTicketNumber(year: number, sequence: number): string {
  if (!Number.isInteger(year) || year < 2000 || year > 9999) {
    throw new RangeError(`Invalid ticket year: ${year}`);
  }
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new RangeError(`Invalid ticket sequence: ${sequence}`);
  }
  return `TKT-${year}-${String(sequence).padStart(6, '0')}`;
}

export function parseTicketNumber(value: string): { year: number; sequence: number } | null {
  const m = TICKET_NUMBER_PATTERN.exec(value);
  if (!m) return null;
  return { year: Number(m[1]), sequence: Number(m[2]) };
}
