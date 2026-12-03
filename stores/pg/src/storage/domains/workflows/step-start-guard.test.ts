import { createWorkflowStepGuardTests } from '@internal/storage-test-utils';
import type { WorkflowRunContinuingAppend } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { PostgresStore } from '../..';
import { TEST_CONFIG } from '../../test-utils';
import type { WorkflowsPG } from '.';

// The adapter declares the argument type itself, so its declarations don't need a newer core; it
// must stay the type core declares. Checked by `tsc`, not at run time.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const continuingArgsMatchCore: Same<
  Parameters<WorkflowsPG['appendWorkflowRunEntriesContinuing']>[0],
  WorkflowRunContinuingAppend
> = true;
void continuingArgsMatchCore;

// COR-1469: independent workers must not replace a committed occurrence with a stale delivery.
describe('Postgres workflow occurrence guards', () => {
  const schemaName = `step_guard_${Date.now()}`;
  const stores = ['a', 'b'].map(id => new PostgresStore({ ...TEST_CONFIG, id: `step-guard-${id}`, schemaName }));

  beforeAll(async () => {
    for (const store of stores) {
      await store.init();
      expect((await store.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
    }
  });
  afterAll(async () => {
    await stores[0]!.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await Promise.all(stores.map(store => store.close()));
  });

  createWorkflowStepGuardTests({ storage: stores[0]!, peerStorage: stores[1]! });
});
