import { pino, type Logger } from 'pino';

/**
 * Structured logger. Known secret-bearing fields are redacted wherever they appear so
 * credentials never reach log files (Module 21).
 */
export const REDACT_PATHS = [
  'password',
  '*.password',
  'newPassword',
  '*.newPassword',
  'currentPassword',
  '*.currentPassword',
  'token',
  '*.token',
  'accessToken',
  '*.accessToken',
  'refreshToken',
  '*.refreshToken',
  'clientSecret',
  '*.clientSecret',
  'client_secret',
  '*.client_secret',
  'authorization',
  '*.authorization',
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  'DB_PASSWORD',
  '*.DB_PASSWORD',
  // mysql2 errors carry the failed statement and its values (email bodies, addresses).
  'err.sql',
  'err.sqlMessage',
  '*.err.sql',
  '*.err.sqlMessage',
];

/** A second destination (the System Health log store) that receives info and above. */
export interface LogSink {
  write(line: string): void;
}

const ORDER = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

export function createLogger(level: string, pretty = false, sink?: LogSink): Logger {
  const options = {
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    base: { service: 'nexticket-server' },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  if (pretty) return pino({ ...options, level, transport: { target: 'pino-pretty', options: { colorize: true } } });
  if (!sink) return pino({ ...options, level });
  // The logger must pass info through for the sink even when the console is quieter.
  const loggerLevel = ORDER.indexOf(level) > ORDER.indexOf('info') ? 'info' : level;
  return pino(
    { ...options, level: loggerLevel },
    pino.multistream([
      { level: level as pino.Level, stream: process.stdout },
      { level: 'info', stream: sink },
    ]),
  );
}
