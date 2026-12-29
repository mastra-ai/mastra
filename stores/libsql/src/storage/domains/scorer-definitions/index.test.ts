import { createClient } from '@libsql/client';
import { TABLE_SCORER_DEFINITIONS } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';

import { ScorerDefinitionsLibSQL } from './index';

describe('ScorerDefinitionsLibSQL', () => {
  it('reads scorers from a table created before the tenancy columns', async () => {
    const client = createClient({ url: 'file::memory:?cache=shared' });

    try {
      const scorers = new ScorerDefinitionsLibSQL({ client });
      await scorers.init();
      await scorers.create({ scorerDefinition: { id: 'tone-check', name: 'Tone check', type: 'llm-judge' } });
      await client.execute(`ALTER TABLE ${TABLE_SCORER_DEFINITIONS} DROP COLUMN organizationId`);
      await client.execute(`ALTER TABLE ${TABLE_SCORER_DEFINITIONS} DROP COLUMN projectId`);

      await new ScorerDefinitionsLibSQL({ client }).init();

      expect((await scorers.getById('tone-check'))?.id).toBe('tone-check');
      expect((await scorers.list()).total).toBe(1);
    } finally {
      client.close();
    }
  });
});
