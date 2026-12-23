import { Mastra } from '@mastra/core/mastra';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createWorkflowBoardEngine } from './board-engine/workflow-engine.js';
import { MastraFactory } from './factory.js';
import { createFactorySecretEncryption } from './secret-encryption.js';

async function bootFactory() {
  const factory = new MastraFactory({
    storage: new LibSQLFactoryStorage({ id: 'evented-agent', url: ':memory:' }),
    auth: null,
    stateSecret: 'evented-agent-test-state-secret',
    configVersion: 'evented-agent-v1',
    boardEngine: createWorkflowBoardEngine,
    secretEncryption: createFactorySecretEncryption({ primary: { id: 'test', key: Buffer.alloc(32, 7) } }),
  });
  const mastra = new Mastra(await factory.prepare());
  await factory.finalize();
  onTestFinished(async () => {
    await factory.shutdown();
    await mastra.shutdown();
  });
  return mastra;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Factory coding agent engine', () => {
  // A run on the evented engine is a chain of pubsub messages, so a redelivering pubsub hands a
  // dead process's step to another process. A durable or plain agent would lose the run instead.
  it.each([undefined, 'durable'])(
    'mounts the coding agent on the evented engine (MASTRACODE_EXPERIMENTAL_AGENT=%s)',
    async selection => {
      vi.stubEnv('MASTRACODE_EVENTED_STORAGE_VERSION', '2');
      if (selection) vi.stubEnv('MASTRACODE_EXPERIMENTAL_AGENT', selection);
      const mastra = await bootFactory();

      const agent = mastra.getAgentById('code-agent');
      expect(agent.durable).toEqual({ executionEngine: 'evented', storageVersion: 2 });
    },
  );
});
