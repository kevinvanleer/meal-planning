import { useState } from 'react';
import { api } from './api.ts';
import { attempt } from './toast.ts';
import { Pending, useBusy, useLoad } from './ui.tsx';

type Invite = { email: string; createdAt: string };

type HouseholdRow = {
  id: number;
  name: string;
  users: number;
  recipes: number;
  importsThisMonth: number;
  importCapMonthly: number;
};

export function Admin() {
  const invites = useLoad(() => api<{ invites: Invite[] }>('/admin/invites'), 'admin-invites');
  const households = useLoad(() => api<{ households: HouseholdRow[] }>('/admin/households'), 'admin-households');
  const [email, setEmail] = useState('');
  const [busy, run] = useBusy();

  const change = (work: () => Promise<unknown>) =>
    run(async () => {
      await attempt(work);
      await invites.reload();
    });

  return (
    <section className="admin">
      <h2>Admin</h2>
      <div className="card">
        <h3>Invite a new household</h3>
        <p className="muted">They sign in with Google using this address and set up their own household.</p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void change(async () => {
              await api('/admin/invites', 'POST', { email });
              setEmail('');
            });
          }}
        >
          <label>
            New household's email
            <input type="email" required value={email} onChange={(event) => setEmail(event.target.value)} />
          </label>
          <button className="primary" disabled={busy}>
            Invite new household
          </button>
        </form>
        <h3>Pending invites</h3>
        {!invites.data && <Pending error={invites.error} retry={invites.reload} />}
        {invites.data?.invites.length === 0 && <p className="muted">None waiting.</p>}
        <ul className="list">
          {invites.data?.invites.map((invite) => (
            <li key={invite.email} className="row spread">
              <span className="email">{invite.email}</span>
              <button
                className="quiet"
                disabled={busy}
                aria-label={`Remove new household invite for ${invite.email}`}
                onClick={() => {
                  if (!window.confirm(`Remove the invite for ${invite.email}?`)) return;
                  void change(() => api(`/admin/invites/${encodeURIComponent(invite.email)}`, 'DELETE'));
                }}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="card">
        <h3>Households</h3>
        {!households.data && <Pending error={households.error} retry={households.reload} />}
        {households.data?.households.length === 0 && <p className="muted">No households yet.</p>}
        <ul className="list">
          {households.data?.households.map((household) => (
            <li key={household.id} className="option">
              <strong>{household.name}</strong>
              <span className="muted">
                People {household.users} · Recipes {household.recipes} · Imports {household.importsThisMonth} /{' '}
                {household.importCapMonthly}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
