import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, loadStoredSession, onSignedOut, tokenStore } from './api';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('API client', () => {
  let calls: { url: string; init: RequestInit }[];
  beforeEach(() => {
    calls = [];
    tokenStore.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('refreshes an expired access token once for concurrent requests, then retries each', async () => {
    tokenStore.access = 'old';
    tokenStore.setRefresh('refresh-1');
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url === '/api/auth/refresh') {
        await new Promise((r) => setTimeout(r, 10));
        return json(200, { accessToken: 'new', refreshToken: 'refresh-2' });
      }
      const auth = (init.headers as Record<string, string>).authorization;
      return auth === 'Bearer new' ? json(200, { ok: url }) : json(401, { error: { code: 'TOKEN_INVALID', message: 'expired' } });
    }));
    const [a, b] = await Promise.all([api.get<{ ok: string }>('/a'), api.get<{ ok: string }>('/b')]);
    expect(a.ok).toBe('/api/a');
    expect(b.ok).toBe('/api/b');
    expect(calls.filter((c) => c.url === '/api/auth/refresh')).toHaveLength(1);
    expect(JSON.parse(String(calls.find((c) => c.url === '/api/auth/refresh')!.init.body))).toEqual({ refreshToken: 'refresh-1', clientType: 'WEB' });
    expect(tokenStore.getRefresh()).toBe('refresh-2');
  });

  it('signs out when the session cannot be refreshed', async () => {
    tokenStore.access = 'old';
    tokenStore.setRefresh('refresh-1');
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      url === '/api/auth/refresh' ? json(401, { error: { code: 'REFRESH_INVALID', message: 'no' } }) : json(401, { error: { code: 'TOKEN_INVALID', message: 'expired' } }),
    ));
    const signedOut = vi.fn();
    const off = onSignedOut(signedOut);
    await expect(api.get('/x')).rejects.toBeInstanceOf(ApiError);
    off();
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(tokenStore.access).toBeNull();
    expect(tokenStore.getRefresh()).toBeNull();
  });

  it('does not refresh when the account itself was revoked', async () => {
    tokenStore.access = 'tok';
    tokenStore.setRefresh('refresh-1');
    const fetchMock = vi.fn(async () => json(401, { error: { code: 'SESSION_REVOKED', message: 'ended' } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(api.get('/x')).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(tokenStore.getRefresh()).toBeNull();
  });

  it('surfaces server errors with code, message and details', async () => {
    tokenStore.access = 'tok';
    vi.stubGlobal('fetch', vi.fn(async () => json(400, { error: { code: 'VALIDATION_FAILED', message: 'Request validation failed', details: [{ path: 'title', message: 'is required' }] } })));
    await expect(api.post('/tickets', {})).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED', details: [{ path: 'title', message: 'is required' }] });
  });

  it('uploads raw bytes as application/octet-stream with the declared type', async () => {
    tokenStore.access = 'tok';
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => json(201, { id: 1 }));
    vi.stubGlobal('fetch', fetchMock);
    await api.upload('/tickets/1/attachments?filename=a.pdf', new Blob(['%PDF'], { type: 'application/pdf' }));
    const init = fetchMock.mock.calls[0]![1];
    expect(init.headers).toMatchObject({ 'content-type': 'application/octet-stream', 'x-file-type': 'application/pdf', authorization: 'Bearer tok' });
    expect(init.body).toBeInstanceOf(Blob);
  });

  it('keeps the refresh token out of localStorage', async () => {
    tokenStore.setRefresh('secret-refresh');
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.getItem('nexticket.rt')).toBe('secret-refresh');
  });

  it('a dropped connection or a busy server never signs anyone out', async () => {
    const signedOut = vi.fn();
    const off = onSignedOut(signedOut);
    for (const refreshAnswer of [() => Promise.reject(new TypeError('Failed to fetch')), () => Promise.resolve(json(429, { error: { code: 'RATE_LIMITED', message: 'wait' } }))]) {
      tokenStore.access = 'old';
      tokenStore.setRefresh('refresh-1');
      vi.stubGlobal('fetch', vi.fn(async (url: string) => (url === '/api/auth/refresh' ? refreshAnswer() : json(401, { error: { code: 'TOKEN_INVALID', message: 'expired' } }))));
      const err = await api.get('/a').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(tokenStore.getRefresh()).toBe('refresh-1');
    }
    // And a request that can't reach the server at all says so.
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    tokenStore.access = 'ok';
    expect(await api.get('/a').catch((e: ApiError) => e.code)).toBe('OFFLINE');
    expect(signedOut).not.toHaveBeenCalled();
    off();
  });

  it('inside the Windows app, the sign-in is kept by the app and the client says DESKTOP', async () => {
    const kept: { token: string | null } = { token: 'stored-refresh-0000000000' };
    (globalThis as Record<string, unknown>).nexticketDesktop = {
      platform: 'windows',
      secureStore: {
        getRefreshToken: async () => kept.token,
        setRefreshToken: async (t: string | null) => { kept.token = t; return true; },
      },
    };
    try {
      sessionStorage.clear();
      await loadStoredSession();
      expect(tokenStore.getRefresh()).toBe('stored-refresh-0000000000');
      vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (url === '/api/auth/refresh') return json(200, { accessToken: 'new', refreshToken: 'rotated-refresh-11111111' });
        return json(200, { ok: true });
      }));
      await api.get('/a');
      expect(JSON.parse(String(calls.find((c) => c.url === '/api/auth/refresh')!.init.body))).toEqual({ refreshToken: 'stored-refresh-0000000000', clientType: 'DESKTOP' });
      await new Promise((r) => setTimeout(r, 0));
      expect(kept.token).toBe('rotated-refresh-11111111');
      expect(sessionStorage.length).toBe(0); // nothing in the page's own storage
      tokenStore.clear();
      await new Promise((r) => setTimeout(r, 0));
      expect(kept.token).toBeNull();
    } finally {
      delete (globalThis as Record<string, unknown>).nexticketDesktop;
    }
  });
});
