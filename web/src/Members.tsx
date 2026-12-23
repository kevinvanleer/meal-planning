import { useState } from 'react';
import { label, RESTRICTIONS } from './format.ts';
import type { Member } from './types.ts';
import { Chips } from './ui.tsx';

export type MemberDraft = Omit<Member, 'id'>;

export const emptyMember: MemberDraft = { name: '', restrictions: [], usuallyEats: true };

export function MemberFields({ member, onChange }: { member: MemberDraft; onChange: (member: MemberDraft) => void }) {
  return (
    <>
      <label>
        Name
        <input required maxLength={200} value={member.name} onChange={(event) => onChange({ ...member, name: event.target.value })} />
      </label>
      <p>Can't eat</p>
      <Chips options={RESTRICTIONS} selected={member.restrictions} format={label} onChange={(restrictions) => onChange({ ...member, restrictions })} />
      <label className="toggle">
        <input type="checkbox" checked={member.usuallyEats} onChange={(event) => onChange({ ...member, usuallyEats: event.target.checked })} />
        Usually eats with us
      </label>
    </>
  );
}

export function MemberCard({
  member,
  save,
  remove,
}: {
  member: Member;
  save: (draft: MemberDraft) => void;
  remove: () => void;
}) {
  const [draft, setDraft] = useState<MemberDraft>(member);
  return (
    <details className="card">
      <summary>
        {member.name}
        <small className="muted">
          {[...member.restrictions.map(label), ...(member.usuallyEats ? [] : ['Occasional'])].join(', ')}
        </small>
      </summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const { name, restrictions, usuallyEats } = draft;
          save({ name, restrictions, usuallyEats });
        }}
      >
        <MemberFields member={draft} onChange={setDraft} />
        <button className="primary">Save</button>
        <button type="button" className="danger" onClick={remove}>
          Remove {member.name}
        </button>
      </form>
    </details>
  );
}
