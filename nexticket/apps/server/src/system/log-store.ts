import type { Pool } from 'mysql2/promise';

/**
 * Keeps application log entries in MySQL so administrators can read them on the System Health
 * page (Module 21). It is a pino destination: it receives every JSON log line, keeps info and
 * above except per-request lines, scrubs anything credential-like, and writes in batches.
 * Writing never throws and never logs (a failing database must not take logging down with it).
 */

const LEVELS: Record<number, 'INFO' | 'WARN' | 'ERROR' | 'FATAL'> = { 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL' };
const SENSITIVE_KEY = /pass(word|phrase)?|secret|token|authori[sz]ation|cookie|api[-_]?key|credential|private[-_]?key|setup[-_]?token/i;
const MAX_CONTEXT_CHARS = 8000;
const MAX_BUFFER = 1000;
/** Fields pino adds to every line; not worth storing again. */
const OMIT = new Set(['level', 'time', 'msg', 'pid', 'hostname', 'service', 'v']);

/** Removes credentials that may appear inside free text (error messages, URLs, headers). */
export function scrubText(s: string): string {
  return s
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED JWT]')
    .replace(/((?:client_secret|password|passwd|pwd|token|access_token|refresh_token|api_key|apikey|secret)\s*[=:]\s*)("?)[^\s"&,;]+/gi, '$1$2[REDACTED]')
    .replace(/(mysql|https?):\/\/([^:/\s@]+):[^@\s/]+@/gi, '$1://$2:[REDACTED]@');
}

/** Deep copy with sensitive keys masked and strings scrubbed. */
export function sanitize(value: unknown, depth = 0): unknown {
  if (value == null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrubText(value.length > 2000 ? `${value.slice(0, 2000)}…` : value);
  if (depth > 6) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitize(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? '[REDACTED]' : sanitize(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export interface StoredLog {
  loggedAt: Date;
  level: 'INFO' | 'WARN' | 'ERROR' | 'FATAL';
  source: string;
  message: string;
  context: Record<string, unknown> | null;
  requestId: string | null;
}

/** Turns one pino JSON line into a stored entry, or null if it isn't kept. */
export function toStoredLog(line: string): StoredLog | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const level = LEVELS[Number(o.level)];
  if (!level) return null;
  if (o.msg === 'request' && level === 'INFO') return null; // per-request lines stay in the server log only
  const err = o.err as { message?: string; type?: string; code?: string; stack?: string } | undefined;
  let message = String(o.msg ?? '');
  if (err?.message) message = message ? `${message}: ${err.message}` : err.message;
  const context: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (!OMIT.has(k) && k !== 'err') context[k] = v;
  if (err) context.error = { type: err.type, code: err.code, stack: err.stack?.split('\n').slice(0, 8).join('\n') };
  let ctx = sanitize(context) as Record<string, unknown>;
  if (JSON.stringify(ctx).length > MAX_CONTEXT_CHARS) ctx = { truncated: true, keys: Object.keys(ctx) };
  const source = typeof o.source === 'string' ? o.source
    : typeof o.worker === 'string' ? o.worker
    : o.mailboxId != null ? 'email'
    : typeof o.module === 'string' ? o.module
    : 'api';
  const time = typeof o.time === 'string' || typeof o.time === 'number' ? new Date(o.time) : new Date();
  return {
    loggedAt: Number.isNaN(time.getTime()) ? new Date() : time,
    level,
    source: source.slice(0, 50),
    message: scrubText(message).slice(0, 1000) || '(no message)',
    context: Object.keys(ctx).length ? ctx : null,
    requestId: typeof o.requestId === 'string' ? o.requestId.slice(0, 64) : null,
  };
}

export class LogStore {
  private pool: Pool | null = null;
  private buffer: StoredLog[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> | null = null;
  dropped = 0;

  constructor(private readonly flushMs = 2000) {}

  /** The pool arrives after the logger exists; entries logged before that wait in the buffer. */
  attach(pool: Pool): void {
    this.pool = pool;
    this.schedule();
  }

  /** pino destination interface. */
  write(line: string): void {
    const entry = toStoredLog(line);
    if (!entry) return;
    if (this.buffer.length >= MAX_BUFFER) {
      this.buffer.shift();
      this.dropped++;
    }
    this.buffer.push(entry);
    if (this.buffer.length >= 100) void this.flush();
    else this.schedule();
  }

  private schedule(): void {
    if (this.timer || !this.pool) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.flushMs);
    this.timer.unref();
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.pool || !this.buffer.length) return;
    const batch = this.buffer.splice(0, 200);
    this.flushing = this.pool
      .query('INSERT INTO system_logs (logged_at, level, source, message, context, request_id) VALUES ?', [
        batch.map((e) => [e.loggedAt, e.level, e.source, e.message, e.context ? JSON.stringify(e.context) : null, e.requestId]),
      ])
      .then(() => undefined)
      .catch(() => {
        this.dropped += batch.length;
      })
      .finally(() => {
        this.flushing = null;
        if (this.buffer.length) this.schedule();
      });
    return this.flushing;
  }
}
