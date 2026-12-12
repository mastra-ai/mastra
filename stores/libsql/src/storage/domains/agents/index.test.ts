import { createClient } from '@libsql/client';
import { TABLE_AGENT_VERSIONS } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { AgentsLibSQL } from '.';

describe('AgentsLibSQL', () => {
  it('adds modelList to an existing agent versions table', async () => {
    const client = createClient({ url: 'file::memory:?cache=shared' });

    try {
      const agents = new AgentsLibSQL({ client });
      await agents.init();
      await client.execute(`ALTER TABLE ${TABLE_AGENT_VERSIONS} DROP COLUMN modelList`);

      await new AgentsLibSQL({ client }).init();

      const columns = await client.execute(`PRAGMA table_info(${TABLE_AGENT_VERSIONS})`);
      expect(columns.rows.map(column => column.name)).toContain('modelList');
    } finally {
      client.close();
    }
  });

  it('reads the latest version of each listed agent in one query', async () => {
    const client = createClient({ url: 'file::memory:?cache=shared' });

    try {
      const agents = new AgentsLibSQL({ client });
      await agents.init();

      for (const id of ['one', 'two']) {
        await agents.create({ agent: { id, name: `${id} v1`, instructions: 'first' } as any });
      }
      // The higher version is written first, so the answer cannot come from the order of the rows.
      await agents.createVersion({
        id: 'one-v3',
        agentId: 'one',
        versionNumber: 3,
        name: 'One v3',
        instructions: 'third',
      } as any);
      await agents.createVersion({
        id: 'two-v2',
        agentId: 'two',
        versionNumber: 2,
        name: 'Two v2',
        instructions: 'second',
      } as any);

      const execute = vi.spyOn(client, 'execute');
      const latest = await agents.getLatestVersions(['one', 'two', 'missing']);

      expect(execute).toHaveBeenCalledTimes(1);
      const statement = execute.mock.calls[0]![0] as { sql: string };
      expect(statement.sql).toContain('MAX(v2."versionNumber")');
      expect([...latest.keys()].sort()).toEqual(['one', 'two']);
      expect(latest.get('one')).toMatchObject({ id: 'one-v3', versionNumber: 3, name: 'One v3' });
      expect(latest.get('two')).toMatchObject({ id: 'two-v2', versionNumber: 2, name: 'Two v2' });
    } finally {
      client.close();
    }
  });

  it('persists a sparse model-only agent override', async () => {
    const client = createClient({ url: 'file::memory:?cache=shared' });

    try {
      const agents = new AgentsLibSQL({ client });
      await agents.init();

      await agents.create({
        agent: {
          id: 'model-owned-agent',
          name: 'Model Owned Agent',
          modelList: [
            {
              id: 'primary',
              provider: 'openai',
              modelId: 'gpt-5.1',
              enabled: true,
              maxRetries: 0,
            },
          ],
        } as any,
      });

      const version = await agents.getVersionByNumber('model-owned-agent', 1);
      expect(version).toMatchObject({
        name: 'Model Owned Agent',
        instructions: '',
        model: {},
        modelList: [
          {
            id: 'primary',
            provider: 'openai',
            modelId: 'gpt-5.1',
            enabled: true,
            maxRetries: 0,
          },
        ],
      });
    } finally {
      client.close();
    }
  });
});
