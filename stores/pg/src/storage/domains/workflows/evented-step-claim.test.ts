import { afterAll, beforeAll, describe, expect } from 'vitest';
import { describeStepClaimCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/step-claim-cases';
import { PostgresStore } from '../../index';
import { TEST_CONFIG } from '../../test-utils';

// Postgres guards evented step writes, so the claim rides on the guarded running write.
describe('Postgres evented step claim', () => {
  const schemaName = `step_claim_${Date.now()}`;
  const storage = new PostgresStore({ ...TEST_CONFIG, id: 'step-claim', schemaName });
  beforeAll(async () => {
    await storage.init();
    expect((await storage.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
  });
  afterAll(async () => {
    await storage.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await storage.close();
  });

  describeStepClaimCases({ getStorage: () => storage, stepGuards: true });
});
