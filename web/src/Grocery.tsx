import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorMessage, request } from './api.ts';
import { AISLES, amount, isAutoPlanned, label } from './format.ts';
import { share, sharedSince } from './jobs.ts';
import { overlay } from './queue.ts';
import { flushQueue, isStalled, onSync, queueCheck, queuedOps } from './sync.ts';
import { attempt, toast } from './toast.ts';
import type { GroceryItem, GroceryLine, GroceryList } from './types.ts';
import { Pending, PlanningWeek, useBusy, WeekNav } from './ui.tsx';

const POLL_MS = 5000;

function useGroceryList(monday: string) {
  const [list, setList] = useState<GroceryList>();
  const [error, setError] = useState<string>();
  const [, setSyncTick] = useState(0);
  const etag = useRef<{ monday: string; value: string | null }>({ monday, value: null });
  const writes = useRef(0);
  const first = useRef<string | null>(null);
  const loaded = useRef<string | null>(null);

  const poll = useCallback(async () => {
    const started = writes.current;
    const known = etag.current.monday === monday ? etag.current.value : null;
    try {
      const response = await request(`/weeks/${monday}/grocery`, known ? { headers: { 'If-None-Match': known } } : {});
      if (response.status !== 304 && started === writes.current) {
        const next = (await response.json()) as GroceryList;
        etag.current = { monday, value: response.headers.get('ETag') };
        loaded.current = monday;
        setList(next);
      }
      setError(undefined);
      void flushQueue();
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }, [monday]);

  const refresh = useCallback(() => {
    writes.current += 1;
    etag.current.value = null;
    return poll();
  }, [poll]);

  useEffect(() => {
    etag.current = { monday, value: null };
    const tick = async () => {
      if (document.visibilityState !== 'visible' || first.current === monday) return;
      if (loaded.current === monday) return poll();
      first.current = monday;
      if (isAutoPlanned(monday)) await share(`week:${monday}`, () => api(`/weeks/${monday}`)).catch(() => {});
      await poll();
      first.current = null;
    };
    void tick();
    const timer = setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [monday, poll]);

  useEffect(
    () =>
      onSync(({ item, conflict }) => {
        setSyncTick((tick) => tick + 1);
        if (!item && !conflict) return;
        writes.current += 1;
        etag.current.value = null;
        setList(
          (current) =>
            current && {
              ...current,
              items: current.items.map((existing) => {
                if (existing.id === item?.id) return item;
                if (existing.id === conflict?.itemId) {
                  return { ...existing, checked: true, checkedById: null, checkedBy: conflict.checkedBy };
                }
                return existing;
              }),
            },
        );
      }),
    [],
  );

  const current = list?.weekStart === monday ? list : undefined;
  return { list: current && { ...current, items: overlay(current.items, queuedOps()) }, error, refresh };
}

const describe = (line: GroceryLine) => `${amount(line.quantity, line.unit)} ${line.label}`.trim();

export function Grocery({ monday, onWeek, userId }: { monday: string; onWeek: (monday: string) => void; userId: number }) {
  const { list, error, refresh } = useGroceryList(monday);
  const [busy, run] = useBusy();
  const [editing, setEditing] = useState(false);
  const [noInstacart, setNoInstacart] = useState(false);
  const change = (work: () => Promise<unknown>) =>
    run(async () => {
      await attempt(work);
      await refresh();
    });

  const shop = () =>
    run(async () => {
      try {
        const { url } = await api<{ url: string }>(`/weeks/${monday}/instacart`, 'POST');
        window.location.assign(url);
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 501) setNoInstacart(true);
        else toast(errorMessage(failure));
      }
    });

  const remaining = list?.items.filter((item) => !item.checked).length ?? 0;

  return (
    <>
      <h1>Grocery</h1>
      <WeekNav monday={monday} onChange={onWeek} />
      {isStalled() && (
        <p className="notice" role="status">
          Offline, will sync.
        </p>
      )}
      {!list ? (
        !error && isAutoPlanned(monday) ? (
          <PlanningWeek key={monday} since={sharedSince(`week:${monday}`) ?? Date.now()} />
        ) : (
          <Pending error={error} retry={refresh} />
        )
      ) : (
        <>
          {list.shoppedAt && (
            <p className="notice">Shopping is done for this week. The list is locked; plan changes show up below.</p>
          )}
          {list.diff && (list.diff.toAdd.length > 0 || list.diff.toRemove.length > 0) && (
            <section className="card">
              <h2>Plan changed since you shopped</h2>
              {list.diff.toAdd.length > 0 && (
                <>
                  <h3>Still to get</h3>
                  <ul>
                    {list.diff.toAdd.map((line, index) => (
                      <li key={index}>{describe(line)}</li>
                    ))}
                  </ul>
                </>
              )}
              {list.diff.toRemove.length > 0 && (
                <>
                  <h3>No longer needed</h3>
                  <ul>
                    {list.diff.toRemove.map((item) => (
                      <li key={item.id}>{describe(item)}</li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}
          {list.items.length === 0 ? (
            <p className="status muted">No items yet. They appear here as soon as meals are planned.</p>
          ) : (
            <div className="row spread">
              <span className="muted">{remaining ? `${remaining} to get` : 'All picked up'}</span>
              <button className="quiet" aria-pressed={editing} onClick={() => setEditing(!editing)}>
                {editing ? 'Done editing' : 'Edit items'}
              </button>
            </div>
          )}
          {AISLES.map((aisle) => {
            const items = list.items
              .filter((item) => item.aisle === aisle)
              .sort((a, b) => Number(a.checked) - Number(b.checked));
            if (items.length === 0) return null;
            return (
              <section key={aisle}>
                <h2 className="aisle">{label(aisle)}</h2>
                <ul className="items card">
                  {items.map((item) => (
                    <Item key={item.id} item={item} userId={userId} editing={editing} change={change} />
                  ))}
                </ul>
              </section>
            );
          })}
          <AddItem busy={busy} add={(body) => change(() => api(`/weeks/${monday}/grocery/items`, 'POST', body))} />
          <div className="stack">
            {(list.items.length > 0 || list.shoppedAt) && (
              <button
                className={list.shoppedAt ? '' : 'primary'}
                disabled={busy}
                onClick={() => void change(() => api(`/weeks/${monday}/grocery/shopped`, 'PUT', { shopped: !list.shoppedAt }))}
              >
                {list.shoppedAt ? 'Reopen shopping' : 'Done shopping'}
              </button>
            )}
            {list.items.length > 0 && (
              <button disabled={busy || noInstacart} onClick={() => void shop()}>
                Shop with Instacart
              </button>
            )}
            {noInstacart && <p className="muted">Instacart isn't set up yet.</p>}
          </div>
        </>
      )}
    </>
  );
}

function Item({
  item,
  userId,
  editing,
  change,
}: {
  item: GroceryItem;
  userId: number;
  editing: boolean;
  change: (work: () => Promise<unknown>) => Promise<void>;
}) {
  return (
    <li className={item.checked ? 'checked' : ''}>
      <label>
        <input type="checkbox" checked={item.checked} onChange={(event) => queueCheck({ itemId: item.id, checked: event.target.checked })} />
        <span>
          <span className="name">{describe(item)}</span>
          {item.checked && item.checkedBy && item.checkedById !== userId && <small>checked by {item.checkedBy}</small>}
        </span>
      </label>
      {editing && (
        <div className="row">
          {item.ingredientId !== null && (
            <button
              className="quiet"
              onClick={() =>
                void change(async () => {
                  await api(`/pantry/${item.ingredientId}`, 'PUT');
                  await api(`/grocery/items/${item.id}`, 'DELETE').catch((failure) => {
                    if (!(failure instanceof ApiError && failure.status === 404)) throw failure;
                  });
                })
              }
            >
              Always have it
            </button>
          )}
          <button className="quiet danger" aria-label={`Remove ${item.label}`} onClick={() => void change(() => api(`/grocery/items/${item.id}`, 'DELETE'))}>
            Remove
          </button>
        </div>
      )}
    </li>
  );
}

function AddItem({ busy, add }: { busy: boolean; add: (body: object) => Promise<void> }) {
  const [name, setName] = useState('');
  const [aisle, setAisle] = useState('other');
  return (
    <form
      className="card"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim()) return;
        void add({ label: name.trim(), aisle });
        setName('');
      }}
    >
      <label>
        Add an item
        <input value={name} maxLength={200} required onChange={(event) => setName(event.target.value)} />
      </label>
      <label>
        Aisle
        <select value={aisle} onChange={(event) => setAisle(event.target.value)}>
          {AISLES.map((option) => (
            <option key={option} value={option}>
              {label(option)}
            </option>
          ))}
        </select>
      </label>
      <button disabled={busy}>Add</button>
    </form>
  );
}
