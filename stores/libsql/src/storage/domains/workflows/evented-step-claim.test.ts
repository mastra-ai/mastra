import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect } from 'vitest';
import { describeStepClaimCases } from '../../../../../../packages/core/src/workflows/evented/test-utils/step-claim-cases';
import { LibSQLStore } from '../../index';

// LibSQL guards evented step writes, so the claim rides on the guarded running write.
describe('LibSQL evented step claim', () => {
  let dir: string;
  let storage: LibSQLStore;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mastra-step-claim-'));
    storage = new LibSQLStore({ id: 'step-claim', url: `file:${join(dir, 'runs.db')}` });
    await storage.init();
    expect((await storage.getStore('workflows'))!.supportsWorkflowStepGuards()).toBe(true);
  });
  afterAll(async () => {
    await storage.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  describeStepClaimCases({ getStorage: () => storage, stepGuards: true });
});
