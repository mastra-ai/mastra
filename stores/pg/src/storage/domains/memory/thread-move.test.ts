import { randomUUID } from 'node:crypto';
import { createThreadMoveTest } from '@internal/storage-test-utils';
import { afterAll, describe } from 'vitest';
import { PostgresStore } from '../../index';
import { TEST_CONFIG } from '../../test-utils';

describe('Postgres thread move', () => {
  const schemaName = `thread_move_${randomUUID().slice(0, 8)}`;
  const storage = new PostgresStore({ ...TEST_CONFIG, id: 'thread-move', schemaName });
  afterAll(async () => {
    await storage.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await storage.close();
  });

  createThreadMoveTest({
    storage,
    refuseOwner: resourceId =>
      storage.db.none(
        `ALTER TABLE "${schemaName}".mastra_messages ADD CONSTRAINT refused_owner CHECK ("resourceId" <> '${resourceId}')`,
      ),
    moveDuring: (threadId, resourceId, during) =>
      storage.db.tx(async t => {
        await t.none(`UPDATE "${schemaName}".mastra_threads SET "resourceId" = $1 WHERE id = $2`, [
          resourceId,
          threadId,
        ]);
        await during();
      }),
  });
});
