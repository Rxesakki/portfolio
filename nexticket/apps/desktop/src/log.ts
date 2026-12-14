import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { redact } from './policy';

/**
 * Application log for the desktop app: one file per day in %APPDATA%\NexTicket\logs, kept for
 * 14 days, with anything token-like removed. Synchronous writes keep the last lines on a crash.
 */
export class DesktopLog {
  constructor(private readonly dir: string, private readonly keepDays = 14) {
    mkdirSync(dir, { recursive: true });
    this.prune();
  }

  private file(): string {
    return path.join(this.dir, `nexticket-${new Date().toISOString().slice(0, 10)}.log`);
  }

  write(level: 'info' | 'warn' | 'error', message: string, detail?: unknown): void {
    const extra = detail === undefined ? '' : ` ${detail instanceof Error ? `${detail.name}: ${detail.message}` : JSON.stringify(detail)}`;
    try {
      appendFileSync(this.file(), redact(`${new Date().toISOString()} ${level.toUpperCase()} ${message}${extra}`) + '\n', { mode: 0o600 });
    } catch {
      // Logging must never take the app down.
    }
  }

  info(m: string, d?: unknown) { this.write('info', m, d); }
  warn(m: string, d?: unknown) { this.write('warn', m, d); }
  error(m: string, d?: unknown) { this.write('error', m, d); }

  private prune(): void {
    const cutoff = Date.now() - this.keepDays * 86_400_000;
    for (const name of readdirSync(this.dir)) {
      const day = /^nexticket-(\d{4}-\d{2}-\d{2})\.log$/.exec(name)?.[1];
      if (day && Date.parse(`${day}T00:00:00Z`) < cutoff) rmSync(path.join(this.dir, name), { force: true });
    }
  }
}
