import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('AgentsMSSQL on a table created before visibility existed', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;

  beforeAll(async () => {
    db = await createTestDatabase('agent_columns');
    const store = db.openStore();
    await store.init();
    await store.pool.request().query(`
      ALTER TABLE [dbo].[mastra_agents] DROP COLUMN [visibility], [favoriteCount];
      INSERT INTO [dbo].[mastra_agents] ([id], [status], [authorId], [metadata], [createdAt], [updatedAt])
      VALUES ('old', 'draft', 'user', '{"team":"a"}', '2026-05-12', '2026-05-12');
    `);
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('adds the columns once and keeps the stored agents', async () => {
    for (let start = 1; start <= 2; start++) {
      const store = db.openStore();
      await store.init();
      const agents = (await store.getStore('agents'))!;

      const id = `new-${start}`;
      await agents.create({
        agent: {
          id,
          name: id,
          instructions: 'Help.',
          model: { provider: 'openai', name: 'gpt-5' },
          authorId: 'user',
          visibility: 'public',
        },
      });
      expect((await agents.getById(id))?.visibility).toBe('public');

      const old = await agents.getById('old');
      expect(old).toMatchObject({ authorId: 'user', metadata: { team: 'a' }, favoriteCount: 0 });
      expect(old?.visibility).toBeUndefined();
    }

    const { recordset } = await db
      .openStore()
      .pool.connect()
      .then(pool =>
        pool
          .request()
          .query(
            `SELECT COLUMN_NAME, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'mastra_agents' AND COLUMN_NAME IN ('visibility', 'favoriteCount') ORDER BY COLUMN_NAME`,
          ),
      );
    expect(recordset).toEqual([
      { COLUMN_NAME: 'favoriteCount', IS_NULLABLE: 'YES' },
      { COLUMN_NAME: 'visibility', IS_NULLABLE: 'YES' },
    ]);
  });

  it('lists agents by visibility', async () => {
    const store = db.openStore();
    await store.init();
    const agents = (await store.getStore('agents'))!;
    for (const [id, visibility] of [
      ['listed-public', 'public'],
      ['listed-private', 'private'],
    ] as const) {
      await agents.create({
        agent: {
          id,
          name: id,
          instructions: 'Help.',
          model: { provider: 'openai', name: 'gpt-5' },
          authorId: 'lister',
          visibility,
        },
      });
    }

    const listed = await agents.list({ visibility: 'public', authorId: 'lister' });
    expect(listed.agents.map(agent => agent.id)).toEqual(['listed-public']);
    expect(listed.total).toBe(1);
  });

  it.each([2, 6])('lets %i servers start at once on a table without the columns', async servers => {
    const pool = await db.openStore().pool.connect();
    await pool
      .request()
      .query(`ALTER TABLE [dbo].[mastra_agents] DROP COLUMN IF EXISTS [visibility], COLUMN IF EXISTS [favoriteCount]`);
    const domains = await Promise.all(
      Array.from({ length: servers }, async () => {
        const store = db.openStore();
        await store.pool.connect();
        return (await store.getStore('agents'))!;
      }),
    );

    await Promise.all(domains.map(agents => agents.init()));

    const { recordset } = await pool
      .request()
      .query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'mastra_agents' AND COLUMN_NAME IN ('visibility', 'favoriteCount')`,
      );
    expect(recordset).toHaveLength(2);
  });
});
