import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { AuthProvider } from '../lib/auth';
import { LoginPage } from './auth';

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
