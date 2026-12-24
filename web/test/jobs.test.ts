import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJob } from '../src/jobs.ts';

const options = { describe: String, settled: () => {} };

test('runs only one request while pending', async () => {
  const job = createJob<number>();
  let calls = 0;
  const work = async () => (calls += 1);
  await Promise.all([job.run(work, options), job.run(work, options)]);
  assert.equal(calls, 1);
  assert.equal(job.get().result, 1);
});

test('keeps earlier results when a later run fails', async () => {
  const job = createJob<string>();
  await job.run(async () => 'found', options);
  await job.run(async () => Promise.reject('down'), options);
  assert.equal(job.get().result, 'found');
  assert.equal(job.get().error, 'down');
  assert.equal(job.get().since, null);
});

test('reports whether anyone was watching when it finished', async () => {
  const job = createJob<number>();
  const seen: boolean[] = [];
  const record = { describe: String, settled: (_: unknown, watched: boolean) => seen.push(watched) };
  const stop = job.watch();
  await job.run(async () => 1, record);
  stop();
  await job.run(async () => 2, record);
  assert.deepEqual(seen, [true, false]);
});

test('drops a result that lands after a reset', async () => {
  const job = createJob<number>();
  const running = job.run(async () => 1, options);
  job.reset();
  await running;
  assert.equal(job.get().result, null);
});
