import { createSampleScore } from '@internal/storage-test-utils';
import { Agent } from '@mastra/core/agent';
import { RequestContext } from '@mastra/core/di';
import { createScorer } from '@mastra/core/evals';
import { Mastra } from '@mastra/core/mastra';
import type { ScoresStorage, StoragePagination } from '@mastra/core/storage';
import { InMemoryStore } from '@mastra/core/storage';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod/v4';
import { HTTPException } from '../http-exception';
import {
  LIST_SCORERS_ROUTE,
  LIST_SCORES_BY_RUN_ID_ROUTE,
  LIST_SCORES_BY_ENTITY_ID_ROUTE,
  SAVE_SCORE_ROUTE,
} from './scores';
import { createTestServerContext } from './test-utils';

function createPagination(args: Partial<StoragePagination>): StoragePagination {
  return {
    page: 0,
    perPage: 10,
    ...args,
  };
}

describe('Scores Handlers', () => {
  let mockStorage: InMemoryStore;
  let scoresStore: ScoresStorage;
  let mastra: Mastra;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockStorage = new InMemoryStore();
    await mockStorage.init();
    scoresStore = (await mockStorage.getStore('scores'))!;

    mastra = new Mastra({
      logger: false,
      storage: mockStorage,
      workflows: {
        'test-workflow': createWorkflow({
          id: 'test-workflow',
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          description: 'test-workflow',
        }).commit(),
      },
      agents: {
        'test-agent': new Agent({
          id: 'test-agent',
          name: 'test-agent',
          instructions: 'test-agent',
          model: {} as any,
        }),
      },
    });
  });

  describe('listScorersHandler', () => {
    it('should return empty object', async () => {
      const result = await LIST_SCORERS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        requestContext: new RequestContext(),
      });
      expect(result).toEqual({});
    });

    it('lists a scorer used on a workflow step once, under its id, with its registration and agent', async () => {
      // The workflow loop keyed entries by scorer name while the agent and registered
      // loops keyed by id, so a scorer with a display name landed under two keys.
      const completeness = createScorer({
        id: 'completeness-scorer',
        name: 'Completeness Scorer',
        description: 'Checks completeness',
      }).generateScore(() => 1);

      const scoredStep = createStep({
        id: 'scored-step',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        execute: async () => ({}),
        scorers: { completeness: { scorer: completeness } },
      });

      const result = await LIST_SCORERS_ROUTE.handler({
        ...createTestServerContext({
          mastra: new Mastra({
            logger: false,
            storage: mockStorage,
            scorers: { completeness },
            workflows: {
              'scored-workflow': createWorkflow({
                id: 'scored-workflow',
                inputSchema: z.object({}),
                outputSchema: z.object({}),
              })
                .then(scoredStep)
                .commit(),
            },
            agents: {
              'scored-agent': new Agent({
                id: 'scored-agent',
                name: 'Scored Agent',
                instructions: 'scored-agent',
                model: {} as any,
                scorers: { completeness: { scorer: completeness } },
              }),
            },
          }),
        }),
        requestContext: new RequestContext(),
      });

      expect(Object.keys(result)).toEqual(['completeness-scorer']);
      expect(result['completeness-scorer']).toMatchObject({
        isRegistered: true,
        agentIds: ['scored-agent'],
        workflowIds: ['scored-workflow'],
      });
    });
  });

  describe('listScoresByRunIdHandler', () => {
    it('should get scores by run ID successfully', async () => {
      const mockScores = [createSampleScore({ scorerId: 'test-1-scorer' })];

      await scoresStore.saveScore(mockScores[0]);

      const pagination = createPagination({ page: 0, perPage: 10 });

      const result = await LIST_SCORES_BY_RUN_ID_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        runId: mockScores?.[0]?.runId,
        page: pagination.page,
        perPage: pagination.perPage as number,
      });

      expect(result.scores).toHaveLength(1);

      expect(result.pagination).toEqual({
        total: 1,
        page: 0,
        perPage: 10,
        hasMore: false,
      });
    });

    it('should handle storage errors gracefully', async () => {
      const pagination = createPagination({ page: 0, perPage: 10 });
      const error = new Error('Storage error');

      scoresStore.listScoresByRunId = vi.fn().mockRejectedValue(error);

      await expect(
        LIST_SCORES_BY_RUN_ID_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          runId: 'test-run-1',
          page: pagination.page,
          perPage: pagination.perPage as number,
        }),
      ).rejects.toThrow(HTTPException);
    });

    it('should handle API errors with status codes', async () => {
      const pagination = createPagination({ page: 0, perPage: 10 });
      const apiError = {
        message: 'Not found',
        status: 404,
      };

      scoresStore.listScoresByRunId = vi.fn().mockRejectedValue(apiError);

      await expect(
        LIST_SCORES_BY_RUN_ID_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          runId: 'test-run-1',
          page: pagination.page,
          perPage: pagination.perPage as number,
        }),
      ).rejects.toThrow(HTTPException);
    });
  });

  describe('listScoresByEntityIdHandler', () => {
    it.each([
      ['should get scores by entity ID successfully', 'AGENT', 'test-agent'],
      ['should work with different entity types', 'WORKFLOW', 'test-workflow'],
    ] as const)('%s', async (_title, entityType, entityId) => {
      const mockScores = [createSampleScore({ entityType, entityId, scorerId: 'foo-scorer' })];
      const pagination = createPagination({ page: 0, perPage: 10 });

      await scoresStore.saveScore(mockScores[0]);

      const result = await LIST_SCORES_BY_ENTITY_ID_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        entityId,
        entityType,
        page: pagination.page,
        perPage: pagination.perPage as number,
      });

      expect(result.scores).toHaveLength(1);

      expect(result.pagination).toEqual({
        total: 1,
        page: 0,
        perPage: 10,
        hasMore: false,
      });
    });

    it('should handle storage errors gracefully', async () => {
      const pagination = createPagination({ page: 0, perPage: 10 });
      const error = new Error('Storage error');

      scoresStore.listScoresByEntityId = vi.fn().mockRejectedValue(error);

      await expect(
        LIST_SCORES_BY_ENTITY_ID_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          entityId: 'test-agent',
          entityType: 'agent',
          page: pagination.page,
          perPage: pagination.perPage as number,
        }),
      ).rejects.toThrow(HTTPException);
    });

    it('should handle API errors with status codes', async () => {
      const pagination = createPagination({ page: 0, perPage: 10 });
      const apiError = {
        message: 'Entity not found',
        status: 404,
      };

      scoresStore.listScoresByEntityId = vi.fn().mockRejectedValue(apiError);

      await expect(
        LIST_SCORES_BY_ENTITY_ID_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          entityId: 'test-agent',
          entityType: 'agent',
          page: pagination.page,
          perPage: pagination.perPage as number,
        }),
      ).rejects.toThrow(HTTPException);
    });
  });

  describe('saveScoreHandler', () => {
    it('should save score successfully', async () => {
      const score = createSampleScore({ scorerId: 'new-score-1' });

      const result = await SAVE_SCORE_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        score,
      });

      // The store stamps its own createdAt/updatedAt, so match them loosely.
      expect(result).toEqual({
        score: {
          ...score,
          createdAt: expect.any(Date),
          updatedAt: expect.any(Date),
        },
      });
    });

    it('should handle storage errors gracefully', async () => {
      const score = createSampleScore({ scorerId: 'new-score-1' });
      const error = new Error('Storage error');

      scoresStore.saveScore = vi.fn().mockRejectedValue(error);

      await expect(
        SAVE_SCORE_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          score,
        }),
      ).rejects.toThrow(HTTPException);
    });

    it('should handle API errors with status codes', async () => {
      const score = createSampleScore({ scorerId: 'new-score-1' });
      const apiError = {
        message: 'Validation error',
        status: 400,
      };

      scoresStore.saveScore = vi.fn().mockRejectedValue(apiError);

      await expect(
        SAVE_SCORE_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          score,
        }),
      ).rejects.toThrow(HTTPException);
    });

    it('should handle score with all optional fields', async () => {
      const score = createSampleScore({ scorerId: 'test-1-scorer' });

      const result = await SAVE_SCORE_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        score,
      });

      // The store stamps its own updatedAt on save.
      expect(result).toEqual({ score: { ...score, updatedAt: expect.any(Date) } });
    });
  });
});
