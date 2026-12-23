import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { fetchPage, isPublicAddress, setNetwork } from '../../src/import/fetch.ts';
import { fakeNetwork } from './fakes.ts';

afterEach(() => setNetwork(null));

test('address classification', () => {
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::',
    '::1',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    '2002:7f00:1::',
    'not-an-ip',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111']) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test('blocked targets are never requested', async () => {
  const { network, requested } = fakeNetwork({}, {
    'internal.example': ['10.0.0.5'],
    'mixed.example': ['93.184.216.34', '127.0.0.1'],
    'metadata.google.internal': ['169.254.169.254'],
  });
  setNetwork(network);
  for (const url of [
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://[::1]:8080/',
    'http://[::ffff:192.168.0.1]/',
    'http://169.254.169.254/computeMetadata/v1/',
    'http://metadata.google.internal/',
    'https://internal.example/',
    'https://mixed.example/',
  ]) {
    await assert.rejects(fetchPage(url), { code: 'blocked_url' }, url);
  }
  assert.deepEqual(requested, []);
});

test('the real resolver blocks localhost', async () => {
  await assert.rejects(fetchPage('http://localhost/'), { code: 'blocked_url' });
});

test('only http and https', async () => {
  for (const url of ['file:///etc/passwd', 'ftp://example.com/', 'nonsense']) {
    await assert.rejects(fetchPage(url), { code: 'invalid_url' }, url);
  }
});

test('redirect to a private address is refused', async () => {
  const { network, requested } = fakeNetwork({
    'https://example.com/a': { status: 302, headers: { location: 'http://169.254.169.254/latest' } },
  });
  setNetwork(network);
  await assert.rejects(fetchPage('https://example.com/a'), { code: 'blocked_url' });
  assert.deepEqual(requested, ['https://example.com/a']);
});

test('follows relative redirects and reports the final URL', async () => {
  setNetwork(
    fakeNetwork({
      'https://example.com/a': { status: 301, headers: { location: '/b' } },
      'https://example.com/b': { body: 'ok' },
    }).network,
  );
  assert.deepEqual(await fetchPage('https://example.com/a'), { url: 'https://example.com/b', html: 'ok' });
});

test('stops after five redirects', async () => {
  const { network, requested } = fakeNetwork({
    'https://example.com/loop': { status: 302, headers: { location: '/loop' } },
  });
  setNetwork(network);
  await assert.rejects(fetchPage('https://example.com/loop'), { code: 'fetch_failed' });
  assert.equal(requested.length, 6);
});

test('error status and oversized body', async () => {
  setNetwork(fakeNetwork({ 'https://example.com/big': { body: 'x'.repeat(3 * 1024 * 1024 + 1) } }).network);
  await assert.rejects(fetchPage('https://example.com/missing'), { code: 'fetch_failed' });
  await assert.rejects(fetchPage('https://example.com/big'), { code: 'too_large' });
});
