import { describe, expect, it } from 'vitest';

import { createFactoryStorageForTests } from '../../test-utils.js';
import { FIRST_RECORDS_ERA } from './board-engine-era.js';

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

  it('names the first era of a deployment that keeps records so records written before eras count in it', async () => {
    const onWorkflow = (await createFactoryStorageForTests()).workItems;
    expect(await onWorkflow.readBoardEngineEra()).toBeUndefined();
    expect(await onWorkflow.enterBoardEngineEra(true)).toBe(FIRST_RECORDS_ERA);
    expect(await onWorkflow.readBoardEngineEra()).toBe(FIRST_RECORDS_ERA);
    // Records written before a switch back and forth don't.
    await onWorkflow.enterBoardEngineEra(false);
    expect(await onWorkflow.enterBoardEngineEra(true)).not.toBe(FIRST_RECORDS_ERA);

    const onDispatcher = (await createFactoryStorageForTests()).workItems;
    expect(await onDispatcher.enterBoardEngineEra(false)).not.toBe(FIRST_RECORDS_ERA);
    expect(await onDispatcher.enterBoardEngineEra(true)).not.toBe(FIRST_RECORDS_ERA);
  });
});
