import { useState, type FormEvent, type ReactNode } from 'react';
import { Navigate, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Button, Field, InlineError, Input, Spinner } from '../components/ui';

const PASSWORD_RULE = 'At least 12 characters, with a letter and a digit. It can’t contain your username.';

function AuthCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex min-h-full items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2">
          <span className="grid size-8 place-items-center rounded-md bg-accent font-bold text-accent-contrast" aria-hidden>N</span>
          <span className="text-lg font-semibold tracking-tight">NexTicket</span>
        </div>
        <div className="rounded-lg border border-line bg-surface p-6 shadow-sm">
          <h1 className="mb-5 text-lg font-semibold">{title}</h1>
          {children}
        </div>
      </div>
    </div>
  );
}

export function LoginPage() {
  const { login, state } = useAuth();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const setup = useQuery({ queryKey: ['setup-status'], queryFn: () => api.get<{ setupRequired: boolean }>('/setup/status') });

  if (setup.data?.setupRequired) return <Navigate to="/setup" replace />;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(identifier.trim(), password);
    } catch (err) {
      setError(err);
      setPassword('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Sign in">
      {state.status === 'signedOut' && state.reason === 'expired' && !error && (
        <p className="mb-4 rounded-md bg-surface-2 px-3 py-2 text-sm text-ink-2">Your session ended. Sign in again.</p>
      )}
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Username or email">
          {(id) => <Input id={id} autoComplete="username" autoFocus value={identifier} onChange={(e) => setIdentifier(e.target.value)} required />}
        </Field>
        <Field label="Password">
          {(id) => <Input id={id} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />}
        </Field>
        <InlineError error={error} />
        <Button type="submit" variant="primary" busy={busy} disabled={!identifier || !password}>
          Sign in
        </Button>
      </form>
    </AuthCard>
  );
}

export function SetupPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const status = useQuery({ queryKey: ['setup-status'], queryFn: () => api.get<{ setupRequired: boolean; setupTokenRequired: boolean }>('/setup/status') });
  const [form, setForm] = useState({ fullName: '', email: '', username: '', password: '', confirm: '', setupToken: '' });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  if (status.isPending) return <Spinner />;
  if (!status.data?.setupRequired) return <Navigate to="/login" replace />;
  const mismatch = form.confirm.length > 0 && form.confirm !== form.password;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (mismatch) return;
    setBusy(true);
    setError(null);
    try {
      const { confirm: _c, setupToken, ...rest } = form;
      await api.post('/setup', { ...rest, ...(setupToken ? { setupToken } : {}) });
      await login(form.username, form.password);
      navigate('/', { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Create the Super Admin">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Full name">{(id) => <Input id={id} value={form.fullName} onChange={set('fullName')} required autoFocus />}</Field>
        <Field label="Email">{(id) => <Input id={id} type="email" value={form.email} onChange={set('email')} required />}</Field>
        <Field label="Username">{(id) => <Input id={id} autoComplete="username" value={form.username} onChange={set('username')} required />}</Field>
        <Field label="Password" hint={PASSWORD_RULE}>
          {(id, d) => <Input id={id} aria-describedby={d} type="password" autoComplete="new-password" value={form.password} onChange={set('password')} required />}
        </Field>
        <Field label="Confirm password" error={mismatch ? 'Passwords don’t match' : null}>
          {(id, d) => <Input id={id} aria-describedby={d} type="password" autoComplete="new-password" value={form.confirm} onChange={set('confirm')} required />}
        </Field>
        {status.data.setupTokenRequired && (
          <Field label="Setup token" hint="From the server’s NEXTICKET_SETUP_TOKEN setting.">
            {(id, d) => <Input id={id} aria-describedby={d} value={form.setupToken} onChange={set('setupToken')} required autoComplete="off" />}
          </Field>
        )}
        <InlineError error={error} />
        <Button type="submit" variant="primary" busy={busy} disabled={mismatch}>
          Create account
        </Button>
      </form>
    </AuthCard>
  );
}

export function ChangePasswordPage() {
  const { reload, logout } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const mismatch = form.confirm.length > 0 && form.confirm !== form.newPassword;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (mismatch) return;
    setBusy(true);
    setError(null);
    try {
      await api.post('/auth/change-password', { currentPassword: form.currentPassword, newPassword: form.newPassword });
      await reload();
      navigate('/', { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthCard title="Choose a new password">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Current password">
          {(id) => <Input id={id} type="password" autoComplete="current-password" value={form.currentPassword} onChange={(e) => setForm({ ...form, currentPassword: e.target.value })} required autoFocus />}
        </Field>
        <Field label="New password" hint={PASSWORD_RULE}>
          {(id, d) => <Input id={id} aria-describedby={d} type="password" autoComplete="new-password" value={form.newPassword} onChange={(e) => setForm({ ...form, newPassword: e.target.value })} required />}
        </Field>
        <Field label="Confirm new password" error={mismatch ? 'Passwords don’t match' : null}>
          {(id, d) => <Input id={id} aria-describedby={d} type="password" autoComplete="new-password" value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} required />}
        </Field>
        <InlineError error={error} />
        <Button type="submit" variant="primary" busy={busy} disabled={mismatch}>
          Save password
        </Button>
        <Button variant="ghost" onClick={() => void logout()}>
          Sign out
        </Button>
      </form>
    </AuthCard>
  );
}
