import { createThreadMoveTest } from '@internal/storage-test-utils';
import { createClient } from '@libsql/client';
import { afterAll, describe } from 'vitest';
import { LibSQLStore } from '../../index';

describe('LibSQL thread move', () => {
  const client = createClient({ url: 'file::memory:?cache=shared' });
  const storage = new LibSQLStore({ id: 'thread-move', client });
  afterAll(() => client.close());

  createThreadMoveTest({
    storage,
    refuseOwner: resourceId =>
      client.execute(
        `CREATE TRIGGER refused_owner BEFORE UPDATE ON mastra_messages WHEN NEW.resourceId = '${resourceId}'
         BEGIN SELECT RAISE(ABORT, 'refused owner'); END`,
      ),
  });
});
