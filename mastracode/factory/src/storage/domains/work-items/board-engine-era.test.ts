import { describe, expect, it } from 'vitest';

import { createFactoryStorageForTests } from '../../test-utils.js';

describe('board engine era', () => {
  it('stays while boots keep the same kind of engine, and changes when they switch', async () => {
    const { workItems } = await createFactoryStorageForTests();
    const dispatcher = await workItems.enterBoardEngineEra(false);
    expect(await workItems.enterBoardEngineEra(false)).toBe(dispatcher);
    const workflow = await workItems.enterBoardEngineEra(true);
    expect(workflow).not.toBe(dispatcher);
    expect(await workItems.enterBoardEngineEra(true)).toBe(workflow);
    const back = await workItems.enterBoardEngineEra(false);
    expect(back).not.toBe(dispatcher);
    expect(back).not.toBe(workflow);
  });

  it('gives processes switching at once one era', async () => {
    const { workItems } = await createFactoryStorageForTests();
    await workItems.enterBoardEngineEra(false);
    const eras = await Promise.all(Array.from({ length: 6 }, () => workItems.enterBoardEngineEra(true)));
    expect(new Set(eras).size).toBe(1);
  });

  it('gives processes booting first at once one era', async () => {
    const { workItems } = await createFactoryStorageForTests();
    const eras = await Promise.all(Array.from({ length: 6 }, () => workItems.enterBoardEngineEra(true)));
    expect(new Set(eras).size).toBe(1);
  });
});
