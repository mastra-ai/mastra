import type { DatasetItem } from '@mastra/client-js';

export const datasetItem = (id: string, input: unknown = `input for ${id}`): DatasetItem => ({
  id,
  datasetId: 'ds-1',
  datasetVersion: 1,
  input,
  createdAt: '2026-08-25T10:00:00.000Z',
  updatedAt: '2026-08-25T10:00:00.000Z',
});

export const twoItems: DatasetItem[] = [datasetItem('item-a', { q: 'alpha' }), datasetItem('item-b', { q: 'beta' })];
