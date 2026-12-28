import { describe, expect, it } from 'vitest';

import { updateStoredAgentConfig } from './index';

const entry = (modelId: string) => ({ id: modelId, provider: 'openai', modelId, enabled: true, maxRetries: 0 });
const model = (name: string) => ({ provider: 'openai', name });

type Version = Parameters<Parameters<typeof updateStoredAgentConfig>[0]['store']['createVersion']>[0];

/** A store where another save takes the next version number just before the first `lostRaces` saves. */
function createRacingStore(first: object, winner: object, lostRaces: number) {
  const versions: Version[] = [{ id: 'v1', agentId: 'a', versionNumber: 1, ...first }];
  return {
    versions,
    getLatestVersion: async () => versions.at(-1)!,
    createVersion: async (version: Version) => {
      if (lostRaces-- > 0) {
        const { versionNumber } = version;
        versions.push({ ...versions.at(-1)!, ...winner, id: `winner-${versionNumber}`, versionNumber });
        throw new Error('UNIQUE constraint failed: agent_versions.versionNumber');
      }
      versions.push(version);
    },
  };
}

const saveModel = (store: ReturnType<typeof createRacingStore>) =>
  updateStoredAgentConfig({
    store,
    agentId: 'a',
    changes: { model: model('c') },
    codeDefined: false,
    getChangedFields: (_, changes) => Object.keys(changes),
  });

describe('updateStoredAgentConfig', () => {
  it('builds on the save that won the version number', async () => {
    const store = createRacingStore(
      { model: model('a'), modelList: [entry('a')], instructions: 'Old' },
      { modelList: [entry('a'), entry('b')], instructions: 'New' },
      1,
    );

    const versionId = await saveModel(store);

    const saved = store.versions.at(-1);
    expect(saved).toMatchObject({ id: versionId, versionNumber: 3, instructions: 'New', model: model('c') });
    expect((saved as { modelList?: object[] }).modelList).toMatchObject([
      { modelId: 'c' },
      { modelId: 'a' },
      { modelId: 'b' },
    ]);
  });

  it('gives up after three lost races', async () => {
    const store = createRacingStore({ model: model('a') }, {}, 3);

    await expect(saveModel(store)).rejects.toThrow('UNIQUE constraint failed');
    expect(store.versions).toHaveLength(4);
  });
});
