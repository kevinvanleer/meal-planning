import pg from 'pg';

const SERVER_URL = 'postgres://cumin:cumin@127.0.0.1:54329';

process.env.DATABASE_URL = `${SERVER_URL}/cumin_test`;
delete process.env.NODE_ENV;

const admin = new pg.Client({ connectionString: `${SERVER_URL}/postgres` });
await admin.connect();
await admin.query('DROP DATABASE IF EXISTS cumin_test WITH (FORCE)');
await admin.query('CREATE DATABASE cumin_test');
await admin.end();
