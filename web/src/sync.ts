import { api, ApiError } from './api.ts';
import { resetJobs } from './jobs.ts';
import { clearPending } from './pending.ts';
import { drain } from './queue.ts';
import type { CheckOp, QueueStore, SendResult } from './queue.ts';
import { toast } from './toast.ts';
import type { GroceryItem } from './types.ts';

const KEY = 'cumin.queue';

type SyncEvent = { item?: GroceryItem; conflict?: { itemId: number; checkedBy: string } };

const listeners = new Set<(event: SyncEvent) => void>();
let flushing: Promise<void> | null = null;
let stalled = false;

const store: QueueStore = {
  read: () => JSON.parse(localStorage.getItem(KEY) ?? '[]') as CheckOp[],
  write: (ops) => localStorage.setItem(KEY, JSON.stringify(ops)),
};

export const queuedOps = () => store.read();
export const isStalled = () => stalled && store.read().length > 0;

export function onSync(listener: (event: SyncEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(event: SyncEvent = {}): void {
  for (const listener of listeners) listener(event);
}

async function send({ itemId, checked }: CheckOp): Promise<SendResult> {
  try {
    const item = await api<GroceryItem>(`/grocery/items/${itemId}/check`, 'PUT', { checked });
    queueMicrotask(() => emit({ item }));
    return 'done';
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 409) return { checkedBy: error.body.checkedBy ?? 'someone else' };
    return error.status === 0 || error.status === 401 || error.status >= 500 ? 'retry' : 'done';
  }
}

export function flushQueue(): Promise<void> {
  flushing ??= drain(store, send, (op, checkedBy) => {
    toast(`Already picked by ${checkedBy}`);
    emit({ conflict: { itemId: op.itemId, checkedBy } });
  })
    .then((emptied) => {
      stalled = !emptied;
      emit();
    })
    .finally(() => {
      flushing = null;
    });
  return flushing;
}

export function queueCheck(op: CheckOp): void {
  store.write([...store.read(), op]);
  emit();
  void flushQueue();
}

export async function clearOfflineData(): Promise<void> {
  localStorage.removeItem(KEY);
  resetJobs();
  clearPending();
  if (!('caches' in window)) return;
  const names = await caches.keys();
  await Promise.all(names.filter((name) => name.startsWith('cumin-api')).map((name) => caches.delete(name)));
}
