import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drain, overlay } from '../src/queue.ts';
import type { CheckOp, SendResult } from '../src/queue.ts';

function memoryStore(initial: CheckOp[]) {
  let ops = initial;
  return {
    read: () => ops,
    write: (next: CheckOp[]) => {
      ops = next;
    },
  };
}

const ops: CheckOp[] = [
  { itemId: 1, checked: true },
  { itemId: 2, checked: true },
  { itemId: 1, checked: false },
];

test('replays in order and empties the queue', async () => {
  const store = memoryStore(ops);
  const sent: CheckOp[] = [];
  const emptied = await drain(
    store,
    async (op) => {
      sent.push(op);
      return 'done';
    },
    () => assert.fail('no conflict expected'),
  );
  assert.equal(emptied, true);
  assert.deepEqual(sent, ops);
  assert.deepEqual(store.read(), []);
});

test('stops at a network failure and keeps the rest', async () => {
  const store = memoryStore(ops);
  const results: SendResult[] = ['done', 'retry'];
  const emptied = await drain(store, async () => results.shift()!, () => {});
  assert.equal(emptied, false);
  assert.deepEqual(store.read(), ops.slice(1));
});

test('drops a conflicting check, reports who, and continues', async () => {
  const store = memoryStore(ops);
  const results: SendResult[] = [{ checkedBy: 'Sam' }, 'done', 'done'];
  const conflicts: string[] = [];
  await drain(
    store,
    async () => results.shift()!,
    (op, checkedBy) => conflicts.push(`${op.itemId}:${checkedBy}`),
  );
  assert.deepEqual(conflicts, ['1:Sam']);
  assert.deepEqual(store.read(), []);
});

test('keeps operations queued while a send is in flight', async () => {
  const store = memoryStore([{ itemId: 1, checked: true }]);
  const sent: number[] = [];
  await drain(
    store,
    async (op) => {
      sent.push(op.itemId);
      if (op.itemId === 1) store.write([...store.read(), { itemId: 3, checked: true }]);
      return 'done';
    },
    () => {},
  );
  assert.deepEqual(sent, [1, 3]);
});

test('overlays the latest queued state on server items', () => {
  const items = [
    { id: 1, checked: true, checkedById: 9, checkedBy: 'Sam' },
    { id: 2, checked: false, checkedById: null, checkedBy: null },
  ];
  assert.deepEqual(
    overlay(items, ops).map((item) => [item.id, item.checked, item.checkedBy]),
    [
      [1, false, null],
      [2, true, null],
    ],
  );
});
