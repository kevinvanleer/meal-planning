import { useState } from 'react';
import { api } from './api.ts';
import { CUISINES, label } from './format.ts';
import { emptyMember, MemberFields } from './Members.tsx';
import { attempt, toast } from './toast.ts';
import { Chips, useBusy } from './ui.tsx';

export function Onboarding({ onDone }: { onDone: () => unknown }) {
  const [name, setName] = useState('');
  const [servings, setServings] = useState(3);
  const [members, setMembers] = useState([emptyMember]);
  const [cuisines, setCuisines] = useState<string[]>([]);
  const [taste, setTaste] = useState('');
  const [busy, run] = useBusy();

  const submit = () =>
    run(async () => {
      const created = await attempt(() => api('/household', 'POST', { name: name.trim(), defaultServings: servings }));
      if (!created) return;
      await attempt(async () => {
        for (const member of members.filter((draft) => draft.name.trim())) await api('/members', 'POST', member);
        await api('/household', 'PATCH', { cuisines });
      });
      if (taste.trim()) {
        await api('/household', 'PATCH', { tasteText: taste.trim() }).catch(() =>
          toast("Couldn't save your taste notes. Add them again in Settings."),
        );
      }
      await onDone();
    });

  return (
    <main>
      <h1>Set up your household</h1>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          Household name
          <input required maxLength={200} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          Servings per meal
          <input type="number" min={1} max={50} required value={servings} onChange={(event) => setServings(Number(event.target.value))} />
        </label>
        <h2>Who's eating?</h2>
        {members.map((member, index) => (
          <fieldset key={index} className="card">
            <legend>Person {index + 1}</legend>
            <MemberFields member={member} onChange={(next) => setMembers(members.map((draft, at) => (at === index ? next : draft)))} />
            {members.length > 1 && (
              <button type="button" className="quiet" onClick={() => setMembers(members.filter((_, at) => at !== index))}>
                Remove person {index + 1}
              </button>
            )}
          </fieldset>
        ))}
        <button type="button" onClick={() => setMembers([...members, emptyMember])}>
          Add another person
        </button>
        <h2>What do you like?</h2>
        <Chips options={CUISINES} selected={cuisines} format={label} onChange={setCuisines} />
        <label>
          What do you like to eat? (optional)
          <textarea rows={3} maxLength={2000} value={taste} onChange={(event) => setTaste(event.target.value)} />
        </label>
        <button className="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Start planning'}
        </button>
      </form>
    </main>
  );
}
