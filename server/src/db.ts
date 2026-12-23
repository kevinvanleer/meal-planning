import pg from 'pg';

pg.types.setTypeParser(pg.types.builtins.INT8, Number);
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
const DATE_ARRAY_OID = 1182;
pg.types.setTypeParser(DATE_ARRAY_OID as number, (value) =>
  value.slice(1, -1).split(',').filter(Boolean),
);

export type Db = {
  query<R extends pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
};

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
pool.on('error', (error) => console.error('idle database client failed', error));

export async function tx<T>(fn: (client: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let failure: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch((rollbackError: Error) => {
      failure = rollbackError;
    });
    throw error;
  } finally {
    client.release(failure);
  }
}

export async function lockHousehold(client: Db, householdId: number): Promise<void> {
  await client.query('SELECT 1 FROM households WHERE id = $1 FOR NO KEY UPDATE', [householdId]);
}
