import type { DatasetItem } from '@mastra/client-js';
import { describe, expect, it } from 'vitest';
import { copyOfItem } from '../dataset-item-copy';

const item: DatasetItem = {
  id: 'item-1',
  datasetId: 'source',
  datasetVersion: 3,
  input: { question: 'What is 2+2?' },
  groundTruth: '4',
  expectedTrajectory: { steps: [{ stepType: 'tool_call', name: 'calculator' }] },
  toolMocks: [{ toolName: 'calculator', args: {}, output: 4 }],
  requestContext: { locale: 'en' },
  metadata: { source: 'quiz' },
  unmockedToolPolicy: 'deny',
  source: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('copyOfItem', () => {
  describe('when the item carries every field', () => {
    it('copies what makes the item, not where it lives', () => {
      expect(copyOfItem(item)).toEqual({
        input: { question: 'What is 2+2?' },
        groundTruth: '4',
        expectedTrajectory: { steps: [{ stepType: 'tool_call', name: 'calculator' }] },
        toolMocks: [{ toolName: 'calculator', args: {}, output: 4 }],
        unmockedToolPolicy: 'deny',
        requestContext: { locale: 'en' },
        metadata: { source: 'quiz' },
      });
    });
  });

  describe('when the item only has an input', () => {
    it('leaves the other fields out', () => {
      const bare: DatasetItem = {
        ...item,
        groundTruth: undefined,
        expectedTrajectory: null,
        toolMocks: null,
        unmockedToolPolicy: null,
        requestContext: null,
        metadata: null,
      };

      expect(copyOfItem(bare)).toEqual({ input: { question: 'What is 2+2?' }, groundTruth: undefined });
    });
  });
});
