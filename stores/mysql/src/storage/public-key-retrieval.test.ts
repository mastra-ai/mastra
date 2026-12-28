import { randomUUID } from 'node:crypto';
import { createPool } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MySQLStore } from './index';

const host = process.env.MYSQL_HOST || 'localhost';
const port = Number(process.env.MYSQL_PORT) || 3306;
const database = process.env.MYSQL_DB || 'mastra';

const admin = createPool({
  host,
  port,
  user: process.env.MYSQL_ROOT_USER || 'root',
  password: process.env.MYSQL_ROOT_PASSWORD || 'root',
  connectionLimit: 1,
  allowPublicKeyRetrieval: true,
});

// A caching_sha2_password user whose credentials aren't cached yet, so the server
// asks for full authentication, which needs its RSA public key when not on TLS.
const user = `pkr_${randomUUID().slice(0, 8)}`;
const password = 'pkr-password';

async function coldAuthCache() {
  await admin.query('FLUSH PRIVILEGES');
}

async function initAndClose(store: MySQLStore) {
  try {
    await store.init();
  } finally {
    await store.close();
  }
}

describe('MySQLStore server public key retrieval', () => {
  beforeAll(async () => {
    await admin.query(`CREATE USER ?@'%' IDENTIFIED WITH caching_sha2_password BY ?`, [user, password]);
    await admin.query(`GRANT ALL ON \`${database}\`.* TO ?@'%'`, [user]);
  });

  afterAll(async () => {
    await admin.query(`DROP USER IF EXISTS ?@'%'`, [user]);
    await admin.end();
  });

  it('refuses to fetch the key over a plain connection by default', async () => {
    await coldAuthCache();
    const store = new MySQLStore({ id: 'pkr-default', host, port, user, password, database, disableInit: true });
    await expect(initAndClose(store)).rejects.toMatchObject({ cause: { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' } });
  });

  it('connects with allowPublicKeyRetrieval', async () => {
    await coldAuthCache();
    const store = new MySQLStore({
      id: 'pkr-host',
      host,
      port,
      user,
      password,
      database,
      allowPublicKeyRetrieval: true,
      disableInit: true,
    });
    await expect(initAndClose(store)).resolves.toBeUndefined();
  });

  it('connects with allowPublicKeyRetrieval=true in the connection string', async () => {
    await coldAuthCache();
    const store = new MySQLStore({
      id: 'pkr-url',
      connectionString: `mysql://${user}:${password}@${host}:${port}/${database}?allowPublicKeyRetrieval=true`,
      disableInit: true,
    });
    await expect(initAndClose(store)).resolves.toBeUndefined();
  });

  it('connects with a trusted serverPublicKey', async () => {
    const [rows] = await admin.query<any[]>("SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'");
    const serverPublicKey: string = rows[0].Value;
    expect(serverPublicKey).toContain('BEGIN PUBLIC KEY');

    await coldAuthCache();
    const store = new MySQLStore({
      id: 'pkr-key',
      host,
      port,
      user,
      password,
      database,
      serverPublicKey,
      disableInit: true,
    });
    await expect(initAndClose(store)).resolves.toBeUndefined();
  });
});
