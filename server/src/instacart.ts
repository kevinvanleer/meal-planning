import { z } from 'zod';
import type { GroceryItem } from './grocery.ts';
import { fail } from './http.ts';

const PRODUCTION_URL = 'https://connect.instacart.com';
const TIMEOUT_MS = 15_000;

const INSTACART_UNITS: Record<string, string> = {
  tsp: 'teaspoon',
  tbsp: 'tablespoon',
  cup: 'cup',
  ml: 'milliliter',
  l: 'liter',
  g: 'gram',
  kg: 'kilogram',
  oz: 'ounce',
  lb: 'pound',
  can: 'can',
  packet: 'package',
  each: 'each',
};

const pageResponse = z.object({ products_link_url: z.url() });

type ShoppingItem = Pick<GroceryItem, 'label' | 'quantity' | 'unit'>;

function toLineItem({ label, quantity, unit }: ShoppingItem) {
  const instacartUnit = INSTACART_UNITS[unit ?? 'each'];
  if (quantity === null) return { name: label };
  if (!instacartUnit) return { name: label, display_text: `${label} (${quantity} ${unit})` };
  return { name: label, line_item_measurements: [{ quantity, unit: instacartUnit }] };
}

export async function createShoppingPage(
  monday: string,
  items: ShoppingItem[],
  apiKey: string,
  send: typeof fetch = fetch,
): Promise<string> {
  let status: number | null = null;
  try {
    const baseUrl = process.env.INSTACART_BASE_URL || PRODUCTION_URL;
    const response = await send(new URL('/idp/v1/products/products_link', baseUrl), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        title: `Cumin: week of ${monday}`,
        link_type: 'shopping_list',
        line_items: items.map(toLineItem),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    if (response.ok) return pageResponse.parse(await response.json()).products_link_url;
  } catch (error) {
    console.error('instacart request failed', error instanceof Error ? error.name : 'unknown');
  }
  fail(502, 'instacart_failed', { status });
}
