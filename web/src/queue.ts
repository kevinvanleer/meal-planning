export type CheckOp = { itemId: number; checked: boolean };

export type QueueStore = { read(): CheckOp[]; write(ops: CheckOp[]): void };

export type SendResult = 'done' | 'retry' | { checkedBy: string };

export function overlay<T extends { id: number; checked: boolean; checkedById: number | null; checkedBy: string | null }>(
  items: T[],
  ops: CheckOp[],
): T[] {
  const latest = new Map(ops.map((op) => [op.itemId, op.checked]));
  return items.map((item) => {
    const checked = latest.get(item.id);
    return checked === undefined || checked === item.checked
      ? item
      : { ...item, checked, checkedById: null, checkedBy: null };
  });
}

export async function drain(
  store: QueueStore,
  send: (op: CheckOp) => Promise<SendResult>,
  onConflict: (op: CheckOp, checkedBy: string) => void,
): Promise<boolean> {
  for (let op = store.read()[0]; op; op = store.read()[0]) {
    const result = await send(op);
    if (result === 'retry') return false;
    store.write(store.read().slice(1));
    if (result !== 'done') onConflict(op, result.checkedBy);
  }
  return true;
}
