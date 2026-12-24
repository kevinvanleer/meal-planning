import { readFileSync } from 'node:fs';
import type { Network } from '../../src/import/fetch.ts';
import type { ModelCaller, ModelRequest } from '../../src/import/model.ts';

export function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), 'utf8');
}

export type Page = { status?: number; headers?: Record<string, string>; body?: string };

export function fakeNetwork(pages: Record<string, Page>, hosts: Record<string, string[]> = {}) {
  const requested: string[] = [];
  const network: Network = {
    async resolve(hostname) {
      return hosts[hostname] ?? ['93.184.216.34'];
    },
    async request(url) {
      requested.push(url.href);
      const page = pages[url.href] ?? { status: 404 };
      return { status: page.status ?? 200, headers: page.headers ?? {}, body: Buffer.from(page.body ?? '') };
    },
  };
  return { network, requested };
}

export function fakeModel(...replies: (object | string)[]) {
  const requests: ModelRequest[] = [];
  const caller: ModelCaller = async (request) => {
    requests.push(request);
    const reply = replies.shift();
    if (reply === undefined) throw new Error('unexpected model call');
    return { text: typeof reply === 'string' ? reply : JSON.stringify(reply), sourceUrls: [] };
  };
  return { caller, requests };
}

export function answers(names: string[], overrides: Record<number, object> = {}) {
  const sure = <T>(value: T) => ({ value, confidence: 0.9 });
  return {
    ingredients: names.map((name, line) => ({
      line,
      name,
      aisle: 'other',
      perishable: false,
      allergens: [],
      allergenConfidence: 1,
      ...overrides[line],
    })),
    cuisine: [sure('Mexican')],
    protein: sure('chicken'),
    method: sure('oven'),
    effort: sure('2'),
    diet: [],
    completeMeal: sure(true),
    course: 'main',
    provides: ['veg', 'protein'],
    mealTypes: ['dinner', 'lunch'],
  };
}
