/**
 * API client. The access token lives only in memory; the refresh token in sessionStorage
 * (cleared when the window closes; the desktop app will keep it in the OS keychain instead).
 * A 401 for an expired access token triggers one shared refresh and a single retry.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const REFRESH_KEY = 'nexticket.rt';

/** Provided by the NexTicket Windows app (apps/desktop/src/preload.ts); absent in a browser. */
export interface DesktopBridge {
  platform: string;
  secureStore: { getRefreshToken(): Promise<string | null>; setRefreshToken(token: string | null): Promise<boolean> };
}
export const desktopBridge = (): DesktopBridge | undefined => (globalThis as { nexticketDesktop?: DesktopBridge }).nexticketDesktop;
/** The server keeps desktop sessions and web sessions apart (sessions list, audit). */
export const clientType = (): 'DESKTOP' | 'WEB' => (desktopBridge() ? 'DESKTOP' : 'WEB');

/**
 * In a browser the refresh token lives in sessionStorage (gone when the window closes). In the
 * Windows app it is kept by the app, encrypted with Windows data protection, so the sign-in
 * survives a restart; a copy is held in memory for the current page.
 */
let desktopRefresh: string | null = null;

export const tokenStore = {
  access: null as string | null,
  getRefresh: () => (desktopBridge() ? desktopRefresh : sessionStorage.getItem(REFRESH_KEY)),
  setRefresh: (t: string | null) => {
    const bridge = desktopBridge();
    if (bridge) {
      desktopRefresh = t;
      void bridge.secureStore.setRefreshToken(t).catch(() => undefined);
    } else if (t) sessionStorage.setItem(REFRESH_KEY, t);
    else sessionStorage.removeItem(REFRESH_KEY);
  },
  clear() {
    this.access = null;
    this.setRefresh(null);
  },
};

/** Loads a sign-in kept by the Windows app (no-op in a browser). Call once at start-up. */
export async function loadStoredSession(): Promise<void> {
  const bridge = desktopBridge();
  if (bridge) desktopRefresh = await bridge.secureStore.getRefreshToken().catch(() => null);
}

type Listener = () => void;
const signedOutListeners = new Set<Listener>();
/** Called when the session can no longer be refreshed (expired, revoked, signed out elsewhere). */
export function onSignedOut(fn: Listener): () => void {
  signedOutListeners.add(fn);
  return () => signedOutListeners.delete(fn);
}

let refreshing: Promise<boolean> | null = null;

/** The server couldn't be reached. Tokens are kept: this is not a sign-out. */
export const offlineError = () => new ApiError(0, 'OFFLINE', "Can't reach the server. Check your connection and try again.");

/**
 * Exchanges the refresh token for new tokens. Concurrent callers share one request.
 * Resolves false only when the server refused the session; a network failure throws
 * offlineError() and keeps the tokens, so a dropped connection never signs anyone out.
 */
export function refreshSession(): Promise<boolean> {
  refreshing ??= (async () => {
    const refreshToken = tokenStore.getRefresh();
    if (!refreshToken) return false;
    let res: Response;
    try {
      res = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken, clientType: clientType() }),
      });
    } catch {
      throw offlineError();
    }
    // Only a definite "no" from the server ends the session (not a proxy error or rate limit).
    if (res.status === 401) {
      tokenStore.clear();
      return false;
    }
    if (!res.ok) throw await toError(res);
    const body = (await res.json()) as { accessToken: string; refreshToken: string };
    tokenStore.access = body.accessToken;
    tokenStore.setRefresh(body.refreshToken);
    return true;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

async function toError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string; details?: unknown } } | null;
  return new ApiError(res.status, body?.error?.code ?? `HTTP_${res.status}`, body?.error?.message ?? res.statusText, body?.error?.details);
}

export interface RequestOptions {
  body?: unknown;
  /** Raw upload; sent as application/octet-stream. */
  file?: Blob;
  signal?: AbortSignal;
  /** Return the response body as a Blob (downloads). */
  blob?: boolean;
  /** Do not attempt token refresh (auth endpoints). */
  noRefresh?: boolean;
}

export async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
  if (!tokenStore.access && !opts.noRefresh && tokenStore.getRefresh()) await refreshSession();
  const send = () => {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (tokenStore.access) headers.authorization = `Bearer ${tokenStore.access}`;
    let body: BodyInit | undefined;
    if (opts.file) {
      headers['content-type'] = 'application/octet-stream';
      if (opts.file.type) headers['x-file-type'] = opts.file.type;
      body = opts.file;
    } else if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    return fetch(`/api${path}`, { method, headers, body, signal: opts.signal }).catch((err: unknown) => {
      if ((err as { name?: string }).name === 'AbortError') throw err;
      throw offlineError();
    });
  };
  let res = await send();
  if (res.status === 401 && !opts.noRefresh) {
    const code = (await res.clone().json().catch(() => null))?.error?.code;
    if (code === 'TOKEN_INVALID' || code === 'UNAUTHORIZED') {
      if (await refreshSession()) res = await send();
    }
    if (res.status === 401) {
      tokenStore.clear();
      signedOutListeners.forEach((fn) => fn());
    }
  }
  if (!res.ok) throw await toError(res);
  if (opts.blob) {
    // Keep the server's file name (Content-Disposition) so saved files are named as the server intends.
    const blob = await res.blob();
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1];
    return (name ? new File([blob], name, { type: blob.type }) : blob) as T;
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const api = {
  get: <T>(path: string, signal?: AbortSignal) => request<T>('GET', path, { signal }),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, { body: body ?? {} }),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, { body }),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, { body }),
  delete: <T = void>(path: string) => request<T>('DELETE', path),
  upload: <T>(path: string, file: Blob) => request<T>('POST', path, { file }),
  download: (path: string) => request<Blob>('GET', path, { blob: true }),
};

/** Query string from an object, skipping empty values. */
export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

/** Saves a Blob through a temporary link (the browser's normal download flow). */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
