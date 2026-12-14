import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PermissionCode } from '@nexticket/shared';
import { api, ApiError, clientType, loadStoredSession, onSignedOut, refreshSession, request, tokenStore } from './api';
import type { Me } from './types';

type AuthState =
  | { status: 'loading' }
  | { status: 'signedOut'; reason?: 'expired' | 'offline' }
  | { status: 'signedIn'; user: Me };

interface AuthApi {
  state: AuthState;
  user: Me | null;
  login: (identifier: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  reload: () => Promise<void>;
  can: (p: PermissionCode) => boolean;
  canAny: (...p: PermissionCode[]) => boolean;
}

const AuthContext = createContext<AuthApi | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading' });
  const queryClient = useQueryClient();

  const loadMe = useCallback(async () => {
    const user = await api.get<Me>('/auth/me');
    setState({ status: 'signedIn', user });
  }, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        await loadStoredSession();
        if (tokenStore.getRefresh() && (await refreshSession())) {
          await loadMe();
          return;
        }
      } catch (err) {
        // Server unreachable: the session is kept for when it is back.
        if (alive && err instanceof ApiError && err.code === 'OFFLINE') {
          setState({ status: 'signedOut', reason: 'offline' });
          return;
        }
      }
      if (alive) setState({ status: 'signedOut' });
    })();
    const off = onSignedOut(() => {
      queryClient.clear();
      setState({ status: 'signedOut', reason: 'expired' });
    });
    return () => {
      alive = false;
      off();
    };
  }, [loadMe, queryClient]);

  const login = useCallback(
    async (identifier: string, password: string) => {
      const res = await request<{ accessToken: string; refreshToken: string }>('POST', '/auth/login', {
        body: { identifier, password, clientType: clientType() },
        noRefresh: true,
      });
      tokenStore.access = res.accessToken;
      tokenStore.setRefresh(res.refreshToken);
      queryClient.clear();
      await loadMe();
    },
    [loadMe, queryClient],
  );

  const logout = useCallback(async () => {
    const refreshToken = tokenStore.getRefresh();
    if (refreshToken) await request('POST', '/auth/logout', { body: { refreshToken }, noRefresh: true }).catch(() => undefined);
    tokenStore.clear();
    queryClient.clear();
    setState({ status: 'signedOut' });
  }, [queryClient]);

  const value = useMemo<AuthApi>(() => {
    const user = state.status === 'signedIn' ? state.user : null;
    const perms = new Set(user?.permissions ?? []);
    return {
      state,
      user,
      login,
      logout,
      reload: loadMe,
      can: (p) => perms.has(p),
      canAny: (...p) => p.some((x) => perms.has(x)),
    };
  }, [state, login, logout, loadMe]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthApi {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}

/** The signed-in user (only inside screens behind the sign-in guard). */
export function useMe(): Me {
  const { user } = useAuth();
  if (!user) throw new Error('useMe without a signed-in user');
  return user;
}
