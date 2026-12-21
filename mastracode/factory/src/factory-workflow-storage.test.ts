import { LibSQLFactoryStorage } from '@mastra/libsql';
import { describe, expect, it, vi } from 'vitest';
import { MastraFactory } from './factory.js';

vi.mock('@mastra/code-sdk', () => ({
  prepareAgentControllerMount: async () => ({
    base: {
      controller: {
        onSessionCreated: () => () => {},
        onSessionDeleted: () => () => {},
        setChannels: () => {},
      },
    },
    mastraArgs: {},
    finalize: async () => {},
  }),
}));

describe('MastraFactory experimentalWorkflowStorageV2', () => {
  it('prepares on a storage adapter that supports workflow storage v2', async () => {
    const storage = new LibSQLFactoryStorage({ url: ':memory:', id: 'workflow-storage-v2-supported' });

    await expect(new MastraFactory({ storage, experimentalWorkflowStorageV2: true }).prepare()).resolves.toBeDefined();
  });

  it('refuses to prepare on a storage adapter without workflow storage v2', async () => {
    const storage = new LibSQLFactoryStorage({ url: ':memory:', id: 'workflow-storage-v2-unsupported' });
    const workflows = (await storage.getMastraStorage().getStore('workflows'))!;
    vi.spyOn(workflows, 'supportsRunJournal').mockReturnValue(false);

    await expect(new MastraFactory({ storage, experimentalWorkflowStorageV2: true }).prepare()).rejects.toThrow(
      "'experimentalWorkflowStorageV2' needs a storage adapter that supports workflow storage v2",
    );
  });

  it('prepares on a storage adapter without workflow storage v2 when the option is off', async () => {
    const storage = new LibSQLFactoryStorage({ url: ':memory:', id: 'workflow-storage-v2-off' });
    const workflows = (await storage.getMastraStorage().getStore('workflows'))!;
    vi.spyOn(workflows, 'supportsRunJournal').mockReturnValue(false);

    await expect(new MastraFactory({ storage }).prepare()).resolves.toBeDefined();
  });
});
