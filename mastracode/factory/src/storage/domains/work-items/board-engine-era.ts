import { randomUUID } from 'node:crypto';
import { UniqueViolationError } from '@mastra/core/storage';
import type { CollectionSchema, FactoryStorageOps } from '@mastra/core/storage';

/**
 * One row for the whole deployment: whether the Factory processes last booted keep board-run
 * records (the workflow board engine) or not (the dispatcher engine), and the era that started
 * when that last changed. A record written in another era may miss what an engine that keeps no
 * records did to its card, so it no longer counts as the card's.
 */
export const FACTORY_BOARD_ENGINE_ERA_SCHEMA: CollectionSchema = {
  name: 'factory_board_engine_era',
  columns: {
    id: { type: 'text', primaryKey: true },
    keeps_records: { type: 'boolean' },
    era: { type: 'text' },
    updated_at: { type: 'timestamp' },
  },
};

const ROW_ID = 'board-engine';

interface EraRow extends Record<string, unknown> {
  id: string;
  keeps_records: boolean;
  era: string;
  updated_at: Date;
}

/**
 * Enters the era of a boot whose engine keeps records or not, and answers it: the current era
 * when the last boot's engine did the same, else a new one. Processes booting at once agree on
 * one era: a switch only lands on the era it read.
 */
export async function enterBoardEngineEra(ops: FactoryStorageOps, keepsRecords: boolean): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const row = await ops.findOne<EraRow>(FACTORY_BOARD_ENGINE_ERA_SCHEMA.name, { id: ROW_ID });
    if (row && Boolean(row.keeps_records) === keepsRecords) return row.era;
    const era = randomUUID();
    if (!row) {
      try {
        await ops.insertOne<EraRow>(FACTORY_BOARD_ENGINE_ERA_SCHEMA.name, {
          id: ROW_ID,
          keeps_records: keepsRecords,
          era,
          updated_at: new Date(),
        });
        return era;
      } catch (error) {
        // Another process booting at once wrote the first era; read it.
        if (!(error instanceof UniqueViolationError)) throw error;
        continue;
      }
    }
    const switched = await ops.updateMany(
      FACTORY_BOARD_ENGINE_ERA_SCHEMA.name,
      { id: ROW_ID, era: row.era },
      { keeps_records: keepsRecords, era, updated_at: new Date() },
    );
    if (switched === 1) return era;
  }
  throw new Error('The board engine era kept changing under this boot.');
}
