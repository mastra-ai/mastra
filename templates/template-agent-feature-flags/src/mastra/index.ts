import { Mastra } from '@mastra/core';
import { createDatabaseStorage } from './storage.ts';

export const mastra = new Mastra({
  storage: createDatabaseStorage(),
});
