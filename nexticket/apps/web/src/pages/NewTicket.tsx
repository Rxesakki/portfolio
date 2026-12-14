import { useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import type { CatalogItem, TicketDetail } from '../lib/types';
import { Button, Dialog, Field, InlineError, Input, Select, Textarea } from '../components/ui';

export function useCatalog() {
  const categories = useQuery({ queryKey: ['catalog', 'categories'], queryFn: () => api.get<{ items: CatalogItem[] }>('/catalog/categories'), staleTime: Infinity });
  const priorities = useQuery({ queryKey: ['catalog', 'priorities'], queryFn: () => api.get<{ items: (CatalogItem & { isDefault: boolean })[] }>('/catalog/priorities'), staleTime: Infinity });
  return { categories: categories.data?.items ?? [], priorities: priorities.data?.items ?? [] };
}

export function NewTicketButton({ children }: { children?: ReactNode }) {
  const { can } = useAuth();
  const [open, setOpen] = useState(false);
  if (!can('tickets.create')) return null;
  return (
    <>
      {children ? (
        <span onClickCapture={() => setOpen(true)}>{children}</span>
      ) : (
        <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setOpen(true)}>
          New ticket
        </Button>
      )}
      {open && <NewTicketDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function NewTicketDialog({ onClose }: { onClose: () => void }) {
  const { can } = useAuth();
  const staff = can('tickets.edit');
  const { categories, priorities } = useCatalog();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [form, setForm] = useState({ title: '', description: '', category: '', priority: 'MEDIUM', forSomeoneElse: false, requesterName: '', requesterEmail: '' });
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  const create = useMutation({
    mutationFn: () =>
      api.post<TicketDetail>('/tickets', {
        title: form.title,
        ...(form.description.trim() ? { description: form.description } : {}),
        ...(form.category ? { category: form.category } : {}),
        ...(staff ? { priority: form.priority } : {}),
        ...(staff && form.forSomeoneElse ? { requester: { name: form.requesterName, email: form.requesterEmail } } : {}),
      }),
    onSuccess: (t) => {
      void qc.invalidateQueries({ queryKey: ['tickets'] });
      void qc.invalidateQueries({ queryKey: ['dashboard'] });
      onClose();
      navigate(`/tickets/${t.ticketNumber}`);
    },
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    create.mutate();
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="New ticket"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" form="new-ticket" busy={create.isPending} disabled={!form.title.trim()}>
            Create ticket
          </Button>
        </>
      }
    >
      <form id="new-ticket" onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Subject">{(id) => <Input id={id} value={form.title} onChange={set('title')} maxLength={500} required autoFocus />}</Field>
        <Field label="Description">{(id) => <Textarea id={id} value={form.description} onChange={set('description')} rows={6} />}</Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Category">
            {(id) => (
              <Select id={id} value={form.category} onChange={set('category')}>
                <option value="">Automatic</option>
                {categories.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
              </Select>
            )}
          </Field>
          {staff && (
            <Field label="Priority">
              {(id) => (
                <Select id={id} value={form.priority} onChange={set('priority')}>
                  {priorities.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}
                </Select>
              )}
            </Field>
          )}
        </div>
        {staff && (
          <fieldset className="flex flex-col gap-3">
            <legend className="mb-1.5 text-xs font-medium text-ink-2">Requester</legend>
            <div className="flex gap-4 text-sm">
              <label className="flex items-center gap-2"><input type="radio" checked={!form.forSomeoneElse} onChange={() => setForm({ ...form, forSomeoneElse: false })} /> Me</label>
              <label className="flex items-center gap-2"><input type="radio" checked={form.forSomeoneElse} onChange={() => setForm({ ...form, forSomeoneElse: true })} /> Someone else</label>
            </div>
            {form.forSomeoneElse && (
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Name">{(id) => <Input id={id} value={form.requesterName} onChange={set('requesterName')} required />}</Field>
                <Field label="Email">{(id) => <Input id={id} type="email" value={form.requesterEmail} onChange={set('requesterEmail')} required />}</Field>
              </div>
            )}
          </fieldset>
        )}
        <InlineError error={create.error} />
      </form>
    </Dialog>
  );
}
