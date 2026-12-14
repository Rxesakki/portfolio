/**
 * Rules of the desktop shell that don't need Electron, so they are unit-tested on their own.
 */

export interface DesktopSettings {
  /** Origin of the central NexTicket server, e.g. https://desk.example.com */
  serverUrl: string | null;
  startAtLogin: boolean;
  bounds: { x?: number; y?: number; width: number; height: number } | null;
}

export const DEFAULT_SETTINGS: DesktopSettings = { serverUrl: null, startAtLogin: false, bounds: null };

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The server address a user typed, reduced to an origin. HTTPS is required; plain HTTP only
 * for this computer (testing). No user names, paths, queries or fragments.
 */
export function normalizeServerUrl(input: string): { ok: true; url: string } | { ok: false; error: string } {
  const raw = input.trim();
  if (!raw) return { ok: false, error: 'Enter the address of your NexTicket server' };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return { ok: false, error: 'That is not a valid web address' };
  }
  if (url.username || url.password) return { ok: false, error: 'The address must not contain a user name or password' };
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
    return { ok: false, error: 'The address must start with https://' };
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    return { ok: false, error: 'Use only the server address, for example https://desk.example.com' };
  }
  return { ok: true, url: url.origin };
}

/** Settings from disk, defensively (a damaged file falls back to defaults). */
export function parseSettings(value: unknown): DesktopSettings {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const server = typeof v.serverUrl === 'string' ? normalizeServerUrl(v.serverUrl) : null;
  const b = v.bounds as Record<string, unknown> | null | undefined;
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x) : undefined);
  const width = num(b?.width);
  const height = num(b?.height);
  return {
    serverUrl: server?.ok ? server.url : null,
    startAtLogin: v.startAtLogin === true,
    bounds: width && height && width >= 400 && height >= 300 ? { x: num(b?.x), y: num(b?.y), width, height } : null,
  };
}

/**
 * Where a navigation may go: the configured server stays in the app, other web and mail
 * links open in the user's browser or mail program, anything else is refused.
 */
export function navigationDecision(target: string, serverOrigin: string | null): 'allow' | 'external' | 'deny' {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return 'deny';
  }
  if (serverOrigin && url.origin === serverOrigin) return 'allow';
  if (url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'mailto:') return 'external';
  return 'deny';
}

/** True when a request comes from a page of the configured server (for the token bridge). */
export function isServerPage(pageUrl: string | undefined, serverOrigin: string | null): boolean {
  if (!pageUrl || !serverOrigin) return false;
  try {
    return new URL(pageUrl).origin === serverOrigin;
  } catch {
    return false;
  }
}

/** Removes anything token-like from a log line. */
export function redact(line: string): string {
  return line
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED JWT]')
    .replace(/((?:token|password|secret)["']?\s*[:=]\s*["']?)[^\s"',&]+/gi, '$1[REDACTED]')
    .replace(/#token=[A-Za-z0-9_-]+/g, '#token=[REDACTED]');
}
