import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJob, forget, planAhead, resetJobs, share, sharedSince } from '../src/jobs.ts';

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

test('shares one request per key until it settles or is forgotten', async () => {
  let calls = 0;
  const work = async () => (calls += 1);
  const [first, second] = await Promise.all([share('week', work), share('week', work)]);
  assert.deepEqual([first, second, calls], [1, 1, 1]);
  await share('week', work);
  const stale = share('week', work);
  forget('week');
  await Promise.all([stale, share('week', work)]);
  assert.equal(calls, 4);
  assert.equal(sharedSince('week'), null);
});

test('reads the weeks ahead one at a time and only once', async () => {
  resetJobs();
  const log: string[] = [];
  const read = async (monday: string) => {
    log.push(`start ${monday}`);
    await new Promise((resolve) => setImmediate(resolve));
    log.push(`end ${monday}`);
  };
  await Promise.all([planAhead(['a', 'b'], read), planAhead(['a', 'b'], read)]);
  assert.deepEqual(log, ['start a', 'end a', 'start b', 'end b']);
});

test('stops reading ahead after a reset and retries after a failure', async () => {
  resetJobs();
  const read: string[] = [];
  await planAhead(['a', 'b'], async (monday) => {
    read.push(monday);
    resetJobs();
  });
  assert.deepEqual(read, ['a']);
  await planAhead(['c'], async () => Promise.reject(new Error('offline')));
  await planAhead(['c'], async (monday) => void read.push(monday));
  assert.deepEqual(read, ['a', 'c']);
});
