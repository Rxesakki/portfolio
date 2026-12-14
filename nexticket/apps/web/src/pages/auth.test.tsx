import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { AuthProvider } from '../lib/auth';
import { ForgotPasswordPage, LoginPage, ResetPasswordPage, tokenFromHash } from './auth';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function renderLogin() {
  const router = createMemoryRouter([{ path: '/login', element: <LoginPage /> }, { path: '/setup', element: <p>setup screen</p> }], { initialEntries: ['/login'] });
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe('sign in', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the server’s message for wrong credentials and clears the password', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/setup/status') return json(200, { setupRequired: false, setupTokenRequired: true });
      if (url === '/api/auth/login') return json(401, { error: { code: 'INVALID_CREDENTIALS', message: 'Invalid username or password' } });
      return json(404, {});
    }));
    renderLogin();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Username or email'), 'alice');
    await user.type(screen.getByLabelText('Password'), 'wrong-password-1');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Invalid username or password');
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
  });

  it('sends people to first-time setup when no Super Admin exists', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { setupRequired: true, setupTokenRequired: true })));
    renderLogin();
    await waitFor(() => expect(screen.getByText('setup screen')).toBeTruthy());
  });
});

function renderPage(path: string, element: ReactElement) {
  const router = createMemoryRouter([{ path, element }, { path: '/login', element: <p>sign-in screen</p> }], { initialEntries: [path] });
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe('password reset', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
  });

  it('reads only well-formed tokens from the fragment', () => {
    expect(tokenFromHash('#token=abcdefghijklmnopqrstuvwxyz_-0123')).toBe('abcdefghijklmnopqrstuvwxyz_-0123');
    expect(tokenFromHash('#token=short')).toBeNull();
    expect(tokenFromHash('#token=<script>alert(1)</script>xxxxxxxxxxxxxxx')).toBeNull();
    expect(tokenFromHash('')).toBeNull();
  });

  it('forgot password always shows the same confirmation', async () => {
    const fetch = vi.fn(async () => json(202, { ok: true }));
    vi.stubGlobal('fetch', fetch);
    renderPage('/forgot-password', <ForgotPasswordPage />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Username or email'), ' alice ');
    await user.click(screen.getByRole('button', { name: 'Email me a link' }));
    expect(await screen.findByRole('status')).toHaveProperty('textContent', expect.stringMatching(/If an active account matches/));
    expect(JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ identifier: 'alice' });
  });

  it('sets the password with the token from the link, then removes it from the address bar', async () => {
    window.history.replaceState(null, '', '/reset-password#token=abcdefghijklmnopqrstuvwxyz0123');
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    renderPage('/reset-password', <ResetPasswordPage />);
    await waitFor(() => expect(window.location.hash).toBe(''));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('New password'), 'Willow-Harbor-5521');
    await user.type(screen.getByLabelText('Confirm new password'), 'Willow-Harbor-552');
    expect(screen.getByText('The passwords don’t match')).toBeTruthy();
    await user.type(screen.getByLabelText('Confirm new password'), '1');
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'You can now sign in with your new password.');
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/auth/password-reset');
    expect(JSON.parse(String(init.body))).toEqual({ token: 'abcdefghijklmnopqrstuvwxyz0123', newPassword: 'Willow-Harbor-5521' });
  });

  it('a link without a token says so', () => {
    renderPage('/reset-password', <ResetPasswordPage />);
    expect(screen.getByRole('heading', { name: 'Link not valid' })).toBeTruthy();
  });
});
