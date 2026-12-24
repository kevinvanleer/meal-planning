import { lockHousehold, tx } from './db.ts';
import { fail } from './http.ts';

type SourceKind = 'url' | 'file' | 'suggest' | 'manual' | 'taste' | 'generated';

export function reserveImport(householdId: number, sourceKind: SourceKind): Promise<number> {
  return tx(async (client) => {
    await lockHousehold(client, householdId);
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO import_log (household_id, source_kind, used_llm)
       SELECT h.id, $2, true FROM households h
       WHERE h.id = $1 AND h.import_cap_monthly > (
         SELECT count(*) FROM import_log l
         WHERE l.household_id = h.id AND l.created_at >= date_trunc('month', now()))
       RETURNING id`,
      [householdId, sourceKind],
    );
    if (!rows[0]) fail(429, 'import_cap_reached');
    return rows[0].id;
  });
}
