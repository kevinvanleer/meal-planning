import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { ImportError } from './errors.ts';

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

const blockedV4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedV4.addSubnet(address, prefix, 'ipv4');
}

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [address, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const) {
  blockedV6.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6');
  return false;
}

type Response = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

export type Network = {
  resolve(hostname: string): Promise<string[]>;
  request(url: URL, address: string, signal: AbortSignal): Promise<Response>;
};

const decompressors: Record<string, (input: Buffer, options: zlib.ZlibOptions) => Promise<Buffer>> = {
  gzip: promisify(zlib.gunzip),
  deflate: promisify(zlib.inflate),
  br: promisify(zlib.brotliDecompress),
};

const realNetwork: Network = {
  async resolve(hostname) {
    const records = await lookup(hostname, { all: true });
    return records.map((record) => record.address);
  },
  request(url, address, signal) {
    return new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const family = isIP(address);
      const request = transport.request(
        url,
        {
          signal,
          agent: false,
          headers: {
            'user-agent': USER_AGENT,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'en-US,en;q=0.9',
            'accept-encoding': 'gzip, deflate, br',
          },
          lookup: (_hostname, options, callback) => {
            if (options.all) callback(null, [{ address, family }]);
            else callback(null, address, family);
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BYTES) {
              request.destroy(new ImportError('too_large', 'Page is larger than 3 MB'));
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', reject);
          response.on('end', () => {
            const raw = Buffer.concat(chunks);
            const decompress = decompressors[response.headers['content-encoding'] ?? ''];
            const body = decompress ? decompress(raw, { maxOutputLength: MAX_BYTES }) : Promise.resolve(raw);
            body.then(
              (decoded) => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: decoded }),
              (cause) => reject(new ImportError('too_large', 'Page could not be decompressed within 3 MB', { cause })),
            );
          });
        },
      );
      request.on('error', reject);
      request.end();
    });
  },
};

let network = realNetwork;

export function setNetwork(replacement: Network | null): void {
  network = replacement ?? realNetwork;
}

function parseUrl(input: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch (cause) {
    throw new ImportError('invalid_url', 'Not a valid URL', { cause });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ImportError('invalid_url', 'Only http and https URLs are supported');
  }
  url.username = '';
  url.password = '';
  return url;
}

async function publicAddress(url: URL): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [host] : await network.resolve(host);
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new ImportError('blocked_url', 'URL does not point to a public address');
  }
  return addresses[0]!;
}

function decode(body: Buffer, contentType: string): string {
  const charset = /charset\s*=\s*"?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export async function fetchPage(
  input: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ url: string; html: string }> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  let url = parseUrl(input);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const address = await abortable(publicAddress(url), signal);
      const { status, headers, body } = await abortable(network.request(url, address, signal), signal);
      if (status >= 300 && status < 400 && headers.location) {
        url = parseUrl(headers.location, url);
        continue;
      }
      if (status < 200 || status >= 300) throw new ImportError('fetch_failed', `Page returned status ${status}`);
      if (body.length > MAX_BYTES) throw new ImportError('too_large', 'Page is larger than 3 MB');
      return { url: url.href, html: decode(body, headers['content-type'] ?? '') };
    }
    throw new ImportError('fetch_failed', 'Too many redirects');
  } catch (cause) {
    if (cause instanceof ImportError) throw cause;
    throw new ImportError('fetch_failed', 'Could not fetch the page', { cause });
  }
}
