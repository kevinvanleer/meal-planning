import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { HTTPException } from 'hono/http-exception';
import { createShoppingPage } from '../src/instacart.ts';

const MONDAY = '2026-12-28';
const beef = { label: 'beef', quantity: 1.5, unit: 'lb' };

function respond(status: number, body: string) {
  const requests: { url: string; init: RequestInit }[] = [];
  const send: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), init: init! });
    return new Response(body, { status });
  };
  return { requests, send };
}

async function failureOf(send: typeof fetch): Promise<unknown> {
  const error = await createShoppingPage(MONDAY, [beef], 'secret-key', send).catch((reason: unknown) => reason);
  assert.ok(error instanceof HTTPException);
  assert.equal(error.status, 502);
  return error.getResponse().json();
}

describe('createShoppingPage', () => {
  afterEach(() => {
    delete process.env.INSTACART_BASE_URL;
  });

  it('maps units Instacart lists and shows other quantities as display text', async () => {
    const { requests, send } = respond(200, '{"products_link_url":"https://example.com/list"}');
    const items = [
      beef,
      { label: 'butter', quantity: 2, unit: 'tbsp' },
      { label: 'onion', quantity: 3, unit: null },
      { label: 'garlic', quantity: 4, unit: 'clove' },
      { label: 'salt', quantity: null, unit: null },
    ];
    assert.equal(await createShoppingPage(MONDAY, items, 'secret-key', send), 'https://example.com/list');
    const { url, init } = requests[0]!;
    assert.equal(url, 'https://connect.instacart.com/idp/v1/products/products_link');
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer secret-key');
    assert.deepEqual(JSON.parse(String(init.body)), {
      title: 'Cumin: week of 2026-12-28',
      link_type: 'shopping_list',
      line_items: [
        { name: 'beef', line_item_measurements: [{ quantity: 1.5, unit: 'pound' }] },
        { name: 'butter', line_item_measurements: [{ quantity: 2, unit: 'tablespoon' }] },
        { name: 'onion', line_item_measurements: [{ quantity: 3, unit: 'each' }] },
        { name: 'garlic', display_text: 'garlic (4 clove)' },
        { name: 'salt' },
      ],
    });
  });

  it('honors INSTACART_BASE_URL', async () => {
    process.env.INSTACART_BASE_URL = 'https://connect.dev.instacart.tools';
    const { requests, send } = respond(200, '{"products_link_url":"https://example.com/list"}');
    await createShoppingPage(MONDAY, [beef], 'secret-key', send);
    assert.equal(requests[0]!.url, 'https://connect.dev.instacart.tools/idp/v1/products/products_link');
  });

  it('reports only the status when the upstream fails', async () => {
    const rejected = respond(401, 'bad secret-key');
    assert.deepEqual(await failureOf(rejected.send), { error: 'instacart_failed', status: 401 });
    assert.deepEqual(await failureOf(respond(200, 'not json').send), { error: 'instacart_failed', status: 200 });
    const offline: typeof fetch = async () => {
      throw new Error('offline');
    };
    assert.deepEqual(await failureOf(offline), { error: 'instacart_failed', status: null });
  });
});
