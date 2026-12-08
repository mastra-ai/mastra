import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { EXPERIMENT_TURNS_INVALID } from '@mastra/core/datasets';
import { createScorer } from '@mastra/core/evals';
import { EventEmitterPubSub } from '@mastra/core/events';
import type { Event } from '@mastra/core/events';
import { coreFeatures } from '@mastra/core/features';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { SpanType } from '@mastra/core/observability';
import { MASTRA_AUTH_TOKEN_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { MASTRA_AUTH_MODE_KEY, MASTRA_USER_KEY, MASTRA_USER_PERMISSIONS_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import {
  experimentResultResponseSchema,
  listDatasetsQuerySchema,
  listExperimentResultsQuerySchema,
  listExperimentsQuerySchema,
  listItemsQuerySchema,
  triggerExperimentBodySchema,
} from '../schemas/datasets';
import { invokeRoute } from '../server-adapter';
import { schemaToJsonSchema } from '../server-adapter/openapi-utils';
import { DATASETS_ROUTES } from '../server-adapter/routes/datasets';
import {
  ADD_ITEM_ROUTE,
  BATCH_INSERT_ITEMS_ROUTE,
  COMPARE_EXPERIMENTS_ROUTE,
  DELETE_ANY_EXPERIMENT_ROUTE,
  DELETE_DATASET_ROUTE,
  DELETE_EXPERIMENT_ROUTE,
  EXPERIMENT_REVIEW_SUMMARY_ROUTE,
  GET_ANY_EXPERIMENT_ROUTE,
  GET_DATASET_ROUTE,
  GET_EXPERIMENT_ROUTE,
  GET_ITEM_ROUTE,
  GET_ITEM_VERSION_ROUTE,
  LIST_ALL_EXPERIMENTS_ROUTE,
  LIST_DATASETS_ROUTE,
  LIST_EXPERIMENTS_ROUTE,
  LIST_ITEMS_ROUTE,
  LIST_ITEM_VERSIONS_ROUTE,
  PURGE_ITEM_ROUTE,
  TRIGGER_EXPERIMENT_ROUTE,
  RUN_EXPERIMENT_ITEM_ROUTE,
  SUBMIT_EXPERIMENT_RESULT_ROUTE,
  FINALIZE_EXPERIMENT_ROUTE,
  LIST_EXPERIMENT_RESULTS_ROUTE,
  UPDATE_DATASET_ROUTE,
  UPDATE_EXPERIMENT_ROUTE,
  UPDATE_EXPERIMENT_RESULT_ROUTE,
  UPDATE_ITEM_ROUTE,
} from './datasets';
import { createTestServerContext } from './test-utils';
import { RECEIVE_WORKFLOW_EVENT_ROUTE } from './workflows';

describe('Datasets Handlers', () => {
  let mockStorage: InMemoryStore;
  let mastra: Mastra;

  beforeEach(async () => {
    mockStorage = new InMemoryStore();
    await mockStorage.init();

    mastra = new Mastra({
      logger: false,
      storage: mockStorage,
    });
  });

  describe('PATCH /datasets/:datasetId/experiments/:experimentId', () => {
    async function createNamedExperiment() {
      const dataset = await mastra.datasets.create({ name: 'Rename DS' });
      await dataset.addItem({ input: { prompt: 'hello' } });
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
        name: 'before',
        description: 'before desc',
      } as any)) as any;
      return { dataset, experimentId: created.experimentId as string };
    }

    it('should update the experiment name and return the updated record', async () => {
      // Given an experiment with an initial name
      const { dataset, experimentId } = await createNamedExperiment();

      // When the name is patched
      const updated = (await UPDATE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId,
        name: 'after',
      } as any)) as any;

      // Then the record reflects the new name and keeps the description
      expect(updated.name).toBe('after');
      expect(updated.description).toBe('before desc');
      const reloaded = (await GET_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId,
      } as any)) as any;
      expect(reloaded.name).toBe('after');
    });

    it('should return 404 when the experiment does not exist', async () => {
      const dataset = await mastra.datasets.create({ name: 'Rename DS' });

      await expect(
        UPDATE_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: 'missing',
          name: 'after',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('should reject an invalid body before the handler', () => {
      expect(UPDATE_EXPERIMENT_ROUTE.bodySchema.safeParse({ name: 42 }).success).toBe(false);
      expect(UPDATE_EXPERIMENT_ROUTE.bodySchema.safeParse({ metadata: [] }).success).toBe(false);
      expect(UPDATE_EXPERIMENT_ROUTE.bodySchema.safeParse({ status: 'completed' }).success).toBe(false);
      expect(UPDATE_EXPERIMENT_ROUTE.bodySchema.safeParse({ name: 'ok', description: 'd' }).success).toBe(true);
    });
  });

  describe('TRIGGER_EXPERIMENT_ROUTE', () => {
    // Exact request body from issue #20539.
    const issueReproductionBody = JSON.parse(`{
      "targetType": "workflow",
      "targetId": "my-workflow",
      "scorerIds": ["my-scorer"],
      "metadata": {
        "model": "anthropic/claude-haiku-4-5"
      }
    }`);

    beforeEach(() => {
      mastra.addScorer(
        createScorer({ id: 'my-scorer', description: 'Always 1' }).generateScore(() => 1),
        'my-scorer',
      );
    });

    async function triggerAndReadBack(body: unknown) {
      const dataset = await mastra.datasets.create({ name: 'Experiment Trigger DS' });
      await dataset.addItem({ input: { prompt: 'hello' } });

      const parsedBody = TRIGGER_EXPERIMENT_ROUTE.bodySchema.parse(body);
      const triggered = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        ...parsedBody,
      } as any)) as any;
      const experiment = await GET_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: triggered.experimentId,
      } as any);

      return { parsedBody, experiment };
    }

    it('preserves issue metadata through parsing, trigger, and readback', async () => {
      const { parsedBody, experiment } = await triggerAndReadBack(issueReproductionBody);

      expect(parsedBody.metadata).toEqual({ model: 'anthropic/claude-haiku-4-5' });
      expect(experiment?.metadata).toEqual({ model: 'anthropic/claude-haiku-4-5' });
    });

    it('preserves optional name and description through the same path', async () => {
      const { parsedBody, experiment } = await triggerAndReadBack({
        ...issueReproductionBody,
        name: 'Named experiment',
        description: 'Experiment description',
      });

      expect(parsedBody.name).toBe('Named experiment');
      expect(parsedBody.description).toBe('Experiment description');
      expect(experiment?.name).toBe('Named experiment');
      expect(experiment?.description).toBe('Experiment description');
    });

    it('rejects invalid name, description, and metadata shapes before the handler', () => {
      const baseBody = { targetType: 'workflow', targetId: 'my-workflow' };

      expect(TRIGGER_EXPERIMENT_ROUTE.bodySchema.safeParse({ ...baseBody, name: 42 }).success).toBe(false);
      expect(TRIGGER_EXPERIMENT_ROUTE.bodySchema.safeParse({ ...baseBody, description: 42 }).success).toBe(false);
      expect(TRIGGER_EXPERIMENT_ROUTE.bodySchema.safeParse({ ...baseBody, metadata: [] }).success).toBe(false);
    });

    it('strips unexpected: 1 and leaves omitted experiment fields absent', () => {
      const parsedBody = TRIGGER_EXPERIMENT_ROUTE.bodySchema.parse({
        targetType: 'workflow',
        targetId: 'my-workflow',
        unexpected: 1,
      });

      expect(parsedBody).not.toHaveProperty('unexpected');
      expect(parsedBody).not.toHaveProperty('name');
      expect(parsedBody).not.toHaveProperty('description');
      expect(parsedBody).not.toHaveProperty('metadata');
    });

    it('preserves existing fields and coerces version through the trigger path', async () => {
      const { parsedBody, experiment } = await triggerAndReadBack({
        targetType: 'workflow',
        targetId: 'my-workflow',
        scorerIds: ['my-scorer'],
        version: '1',
        agentVersion: 'agent-version-1',
        maxConcurrency: 2,
        requestContext: { source: 'test' },
        versions: { defaultStatus: 'published' },
      });

      expect(parsedBody).toMatchObject({
        targetType: 'workflow',
        targetId: 'my-workflow',
        scorerIds: ['my-scorer'],
        version: 1,
        agentVersion: 'agent-version-1',
        maxConcurrency: 2,
        requestContext: { source: 'test' },
        versions: { defaultStatus: 'published' },
      });
      expect(experiment?.datasetVersion).toBe(1);
    });

    it('returns 400 and creates no experiment when a scorer id is unknown', async () => {
      const dataset = await mastra.datasets.create({ name: 'Unknown scorer DS' });
      await dataset.addItem({ input: { prompt: 'hello' } });

      await expect(
        TRIGGER_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          ...TRIGGER_EXPERIMENT_ROUTE.bodySchema.parse({ ...issueReproductionBody, scorerIds: ['typo-scorer'] }),
        } as any),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('typo-scorer') });
      expect((await dataset.listExperiments({ page: 0, perPage: 10 })).experiments).toHaveLength(0);
    });

    it('converts a live RequestContext before forwarding to the dataset', async () => {
      const requestContext = new RequestContext();
      requestContext.set('tenantId', 'tenant-1');
      const startExperimentAsync = vi.fn().mockResolvedValue({
        experimentId: 'experiment-1',
        status: 'pending',
        totalItems: 1,
      });
      vi.spyOn(mastra.datasets, 'get').mockResolvedValue({ startExperimentAsync } as any);

      const parsedBody = TRIGGER_EXPERIMENT_ROUTE.bodySchema.parse({
        targetType: 'workflow',
        targetId: 'my-workflow',
      });
      await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: 'dataset-1',
        ...parsedBody,
        requestContext,
      } as any);

      expect(startExperimentAsync).toHaveBeenCalledWith(
        expect.objectContaining({ requestContext: { tenantId: 'tenant-1' } }),
      );
    });

    it('forwards agentModel to the dataset as a provider/modelId router string', async () => {
      const startExperimentAsync = vi.fn().mockResolvedValue({
        experimentId: 'experiment-1',
        status: 'pending',
        totalItems: 1,
      });
      vi.spyOn(mastra.datasets, 'get').mockResolvedValue({ startExperimentAsync } as any);

      const parsedBody = TRIGGER_EXPERIMENT_ROUTE.bodySchema.parse({
        targetType: 'agent',
        targetId: 'my-agent',
        agentModel: { provider: 'openai', modelId: 'gpt-5-mini' },
      });
      await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: 'dataset-1',
        ...parsedBody,
      } as any);

      expect(startExperimentAsync).toHaveBeenCalledWith(
        expect.objectContaining({ targetType: 'agent', targetId: 'my-agent', agentModel: 'openai/gpt-5-mini' }),
      );
    });

    describe('durable', () => {
      let generate: ReturnType<typeof vi.fn>;
      let events: Event[];

      beforeEach(async () => {
        const agent = new Agent({ id: 'durable-agent', name: 'durable-agent', instructions: 'test', model: {} as any });
        generate = vi.fn().mockResolvedValue({ text: 'answer' });
        vi.spyOn(agent, 'getModel').mockResolvedValue({ specificationVersion: 'v2' } as any);
        vi.spyOn(agent, 'generate').mockImplementation(generate as any);
        mastra = new Mastra({
          logger: false,
          storage: mockStorage,
          pubsub: new EventEmitterPubSub(),
          agents: { 'durable-agent': agent },
        });
        events = [];
        await mastra.pubsub.subscribe('workflows', event => {
          events.push(event);
        });
      });

      const push = (event: Event) =>
        RECEIVE_WORKFLOW_EVENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          event: JSON.parse(JSON.stringify({ ...event, createdAt: new Date().toISOString() })),
        } as any);

      async function trigger(body: Record<string, unknown>, requestContext?: RequestContext) {
        const dataset = await mastra.datasets.create({ name: 'Durable DS' });
        await dataset.addItem({ input: { prompt: 'hello' } });
        const parsedBody = TRIGGER_EXPERIMENT_ROUTE.bodySchema.parse({
          targetType: 'agent',
          targetId: 'durable-agent',
          ...body,
        });
        const triggered = (await TRIGGER_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          ...parsedBody,
          ...(requestContext ? { requestContext } : {}),
        } as any)) as any;
        return { dataset, triggered };
      }

      it('starts the experiment workflow and leaves running it to whatever handles its events', async () => {
        const { dataset, triggered } = await trigger({
          durable: true,
          maxConcurrency: 2,
          itemTimeout: 5000,
          maxRetries: 1,
        });

        expect(triggered).toMatchObject({ status: 'pending', totalItems: 1, startedAt: null });
        await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
        expect(events[0]).toMatchObject({
          type: 'workflow.start',
          runId: triggered.experimentId,
          data: {
            workflowId: '__mastra-experiment',
            prevResult: {
              output: {
                datasetId: dataset.id,
                experimentId: triggered.experimentId,
                maxConcurrency: 2,
                itemTimeout: 5000,
                maxRetries: 1,
              },
            },
          },
        });

        await new Promise(resolve => setTimeout(resolve, 100));
        const experiment = (await GET_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: triggered.experimentId,
        } as any)) as any;
        expect(experiment).toMatchObject({ status: 'pending', startedAt: null });
        expect(generate).not.toHaveBeenCalled();
      });

      it('carries a live RequestContext into the start event as plain JSON', async () => {
        const requestContext = new RequestContext();
        requestContext.set('projectId', 'project-1');
        const { triggered } = await trigger({ durable: true }, requestContext);

        await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
        expect(events[0]?.data.prevResult.output).toMatchObject({
          experimentId: triggered.experimentId,
          requestContext: { projectId: 'project-1' },
        });
      });

      it("keeps the caller's auth token and user out of the start event and the run snapshot", async () => {
        const requestContext = new RequestContext();
        requestContext.set('projectId', 'project-1');
        requestContext.set(MASTRA_AUTH_TOKEN_KEY, 'secret-token');
        requestContext.set('mastra__user', { id: 'secret-user' });
        const { triggered } = await trigger({ durable: true }, requestContext);

        await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
        expect(events[0]?.data.prevResult.output.requestContext).toEqual({ projectId: 'project-1' });
        const workflows = (await mockStorage.getStore('workflows'))!;
        const snapshot = await workflows.loadWorkflowSnapshot({
          workflowName: '__mastra-experiment',
          runId: triggered.experimentId,
        });
        expect(snapshot).toBeTruthy();
        expect(JSON.stringify(snapshot)).not.toContain('secret-');
      });

      it('refuses a pushed start for an experiment run that was never started, and accepts the real one', async () => {
        const { dataset, triggered } = await trigger({ durable: true });
        await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
        const realStart = events[0]!;
        const forged = { ...realStart, id: 'forged', runId: crypto.randomUUID() };
        await expect(push(forged)).rejects.toMatchObject({ status: 404 });
        expect(generate).not.toHaveBeenCalled();
        const experiment = (await GET_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: triggered.experimentId,
        } as any)) as any;
        expect(experiment).toMatchObject({ status: 'pending' });

        await expect(push(realStart)).resolves.toMatchObject({ ok: true });
      });

      it.each([
        [
          'names another experiment',
          (output: Record<string, unknown>, victim: Record<string, unknown>) => ({
            ...output,
            datasetId: victim.datasetId,
            experimentId: victim.experimentId,
          }),
        ],
        [
          'carries its own request context',
          (output: Record<string, unknown>) => ({
            ...output,
            requestContext: { mastra__user: { id: 'someone-else' } },
          }),
        ],
      ])('refuses a pushed start for an existing experiment run that %s', async (_, forge) => {
        const victim = await trigger({ durable: true });
        const own = await trigger({ durable: true });
        await vi.waitFor(() => expect(events.length).toBe(2));
        const [victimStart, ownStart] = [victim, own].map(({ triggered }) =>
          events.find(event => event.runId === triggered.experimentId)!,
        );
        const victimInput = (victimStart!.data as any).prevResult.output;
        const ownData = ownStart!.data as any;
        const forged = {
          ...ownStart!,
          id: 'forged',
          data: {
            ...ownData,
            prevResult: { ...ownData.prevResult, output: forge(ownData.prevResult.output, victimInput) },
          },
        };

        await expect(push(forged)).rejects.toMatchObject({ status: 400 });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(events).toHaveLength(2);
        expect(generate).not.toHaveBeenCalled();
      });

      it('runs a real experiment to completion when every event comes through the push route', async () => {
        const { dataset, triggered } = await trigger({ durable: true, maxConcurrency: 2 });
        for (let next = 0; next < 200; next++) {
          await vi.waitFor(() => expect(events.length).toBeGreaterThan(next));
          const event = events[next]!;
          await expect(push(event)).resolves.toMatchObject({ ok: true });
          if (event.type === 'workflow.end') break;
        }

        const experiment = (await GET_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: triggered.experimentId,
        } as any)) as any;
        expect(experiment).toMatchObject({ status: 'completed', succeededCount: 1, failedCount: 0 });
        expect(generate).toHaveBeenCalledTimes(1);
      });

      it('refuses a pushed event whose run id differs from the run it is filed under', async () => {
        const victim = await trigger({ durable: true });
        const own = await trigger({ durable: true });
        await vi.waitFor(() => expect(events.length).toBe(2));
        const ownStart = events.find(event => event.runId === own.triggered.experimentId)!;
        const forged = {
          ...ownStart,
          id: 'forged',
          data: { ...(ownStart.data as any), runId: victim.triggered.experimentId },
        };

        await expect(push(forged)).rejects.toMatchObject({ status: 400 });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(events).toHaveLength(2);
      });

      it('refuses a pushed step event that swaps the run input', async () => {
        const victim = await trigger({ durable: true });
        const own = await trigger({ durable: true });
        await vi.waitFor(() => expect(events.length).toBe(2));
        const ownStart = events.find(event => event.runId === own.triggered.experimentId)!;
        await expect(push(ownStart)).resolves.toMatchObject({ ok: true });
        await vi.waitFor(() => expect(events.some(event => event.type === 'workflow.step.run')).toBe(true));
        const stepRun = events.find(event => event.type === 'workflow.step.run')!;
        const data = stepRun.data as any;
        const forged = {
          ...stepRun,
          id: 'forged',
          data: {
            ...data,
            stepResults: {
              ...data.stepResults,
              input: {
                ...data.stepResults.input,
                datasetId: victim.dataset.id,
                experimentId: victim.triggered.experimentId,
              },
            },
          },
        };

        await expect(push(forged)).rejects.toMatchObject({ status: 400 });
        await expect(push(stepRun)).resolves.toMatchObject({ ok: true });
      });

      async function victimAndOwnRun() {
        const victim = await trigger({ durable: true });
        const own = await trigger({ durable: true });
        await vi.waitFor(() => expect(events.length).toBe(2));
        const ownStart = events.find(event => event.runId === own.triggered.experimentId)!;
        const victimStart = events.find(event => event.runId === victim.triggered.experimentId)!;
        const victimInput = (victimStart.data as any).prevResult.output;
        const victimExperiment = async () =>
          (await GET_EXPERIMENT_ROUTE.handler({
            ...createTestServerContext({ mastra }),
            datasetId: victim.dataset.id,
            experimentId: victim.triggered.experimentId,
          } as any)) as any;
        return { ownStart, victimInput, victimExperiment };
      }

      it.each([
        [
          'a resume that carries another experiment as its input',
          (start: Event, victimInput: unknown) => ({
            ...start,
            type: 'workflow.resume',
            data: { ...(start.data as any), prevResult: { status: 'success', output: victimInput } },
          }),
        ],
        ['a suspend', (start: Event) => ({ ...start, type: 'workflow.suspend' })],
        ['an event type an experiment never sends', (start: Event) => ({ ...start, type: 'workflow.whatever' })],
        [
          'a time travel to another experiment',
          (start: Event, victimInput: unknown) => ({
            ...start,
            data: {
              ...(start.data as any),
              timeTravel: {
                executionPath: [0],
                steps: ['prepare'],
                inputData: victimInput,
                stepResults: { input: victimInput },
              },
            },
          }),
        ],
        [
          'a restart that carries another experiment as its input',
          (start: Event, victimInput: unknown) => ({
            ...start,
            data: {
              ...(start.data as any),
              restart: { activePaths: [0], activeStepsPath: {}, stepResults: { input: victimInput } },
            },
          }),
        ],
      ])('refuses %s on an existing experiment run', async (_, forge) => {
        const { ownStart, victimInput, victimExperiment } = await victimAndOwnRun();

        await expect(push({ ...forge(ownStart, victimInput), id: 'forged' } as Event)).rejects.toMatchObject({
          status: 400,
        });
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(events).toHaveLength(2);
        expect(generate).not.toHaveBeenCalled();
        expect(await victimExperiment()).toMatchObject({ status: 'pending' });
      });

      it("never lets a step event's previous result choose the experiment the first step prepares", async () => {
        const { ownStart, victimInput, victimExperiment } = await victimAndOwnRun();
        await expect(push(ownStart)).resolves.toMatchObject({ ok: true });
        await vi.waitFor(() => expect(events.some(event => event.type === 'workflow.step.run')).toBe(true));
        const stepRun = events.find(event => event.type === 'workflow.step.run')!;
        const data = stepRun.data as any;

        await push({
          ...stepRun,
          id: 'forged',
          data: { ...data, prevResult: { status: 'success', output: victimInput } },
        }).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(await victimExperiment()).toMatchObject({ status: 'pending', startedAt: null });
      });

      it('returns 400 for a config a durable run cannot store', async () => {
        const requestContext = new RequestContext();
        requestContext.set('callback', () => 1);

        await expect(trigger({ durable: true }, requestContext)).rejects.toMatchObject({ status: 400 });
        expect(events).toEqual([]);
      });

      it('returns 400 instead of running in-process when the installed core has no durable experiments', async () => {
        // Older cores don't have the experiment workflow and would ignore `durable`.
        Object.defineProperty(mastra, '__ensureExperimentWorkflow', { value: undefined });

        await expect(trigger({ durable: true })).rejects.toMatchObject({
          status: 400,
          message: expect.stringContaining('@mastra/core'),
        });
        const { experiments } = await (await mockStorage.getStore('experiments'))!.listExperiments({
          pagination: { page: 0, perPage: 100 },
        });
        expect(experiments.filter(experiment => experiment.targetId === 'durable-agent')).toEqual([]);
        await new Promise(resolve => setTimeout(resolve, 50));
        expect(generate).not.toHaveBeenCalled();
        expect(events).toEqual([]);
      });

      it('rejects invalid durable, maxConcurrency, itemTimeout and maxRetries before the handler', () => {
        const base = { targetType: 'agent', targetId: 'durable-agent' };
        const parse = (body: Record<string, unknown>) =>
          TRIGGER_EXPERIMENT_ROUTE.bodySchema.safeParse({ ...base, ...body }).success;

        expect(parse({ durable: 'yes' })).toBe(false);
        expect(parse({ maxConcurrency: 0 })).toBe(false);
        expect(parse({ maxConcurrency: 2.5 })).toBe(false);
        expect(parse({ itemTimeout: 0 })).toBe(false);
        expect(parse({ itemTimeout: 1.5 })).toBe(false);
        expect(parse({ maxRetries: -1 })).toBe(false);
        expect(parse({ maxRetries: 0.5 })).toBe(false);
        expect(parse({ durable: true, maxConcurrency: 1, itemTimeout: 1000, maxRetries: 0 })).toBe(true);
      });

      it('still runs in-process without durable', async () => {
        const { triggered } = await trigger({});

        expect(triggered.startedAt).toBeInstanceOf(Date);
        await vi.waitFor(() => expect(generate).toHaveBeenCalled());
        expect(events).toEqual([]);
      });
    });

    describe('agentModel validation', () => {
      const agentModel = { provider: 'openai', modelId: 'gpt-5-mini' };
      const parse = (body: Record<string, unknown>) => TRIGGER_EXPERIMENT_ROUTE.bodySchema.safeParse(body);

      it('accepts agentModel for agent targets', () => {
        const result = parse({ targetType: 'agent', targetId: 'a', agentModel });
        expect(result.success && result.data.agentModel).toEqual(agentModel);
      });

      it('rejects agentModel for non-agent targets', () => {
        expect(parse({ targetType: 'workflow', targetId: 'w', agentModel }).success).toBe(false);
      });

      it('rejects agentModel on create-only experiments', () => {
        expect(parse({ start: false, targetType: 'agent', targetId: 'a', agentModel }).success).toBe(false);
      });

      it.each([{ provider: 'openai' }, { modelId: 'gpt-5-mini' }, { provider: '', modelId: 'gpt-5-mini' }])(
        'rejects incomplete agentModel %o',
        partial => {
          expect(parse({ targetType: 'agent', targetId: 'a', agentModel: partial }).success).toBe(false);
        },
      );
    });
  });

  describe('COMPARE_EXPERIMENTS_ROUTE', () => {
    async function createExperimentWithOutput(datasetId: string, itemId: string, output: string) {
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId,
        start: false,
      } as any)) as any;
      await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId,
        experimentId: created.experimentId,
        itemId,
        output,
      } as any);
      await FINALIZE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId,
        experimentId: created.experimentId,
      } as any);
      return created.experimentId as string;
    }

    describe('when three experiments are compared', () => {
      it('returns a result for every experiment on each item', async () => {
        const dataset = await mastra.datasets.create({ name: 'Compare DS' });
        const item = await dataset.addItem({ input: { q: 'q1' } });
        const ids = [
          await createExperimentWithOutput(dataset.id, item.id, 'one'),
          await createExperimentWithOutput(dataset.id, item.id, 'two'),
          await createExperimentWithOutput(dataset.id, item.id, 'three'),
        ];

        const body = COMPARE_EXPERIMENTS_ROUTE.bodySchema.parse({ experimentIds: ids, baselineId: ids[1] });
        const result = (await COMPARE_EXPERIMENTS_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          ...body,
        } as any)) as any;

        expect(result.baselineId).toBe(ids[1]);
        expect(result.items).toHaveLength(1);
        expect(Object.keys(result.items[0].results).sort()).toEqual([...ids].sort());
        expect(ids.map(id => result.items[0].results[id].output)).toEqual(['one', 'two', 'three']);
      });
    });

    describe('when ten experiments are compared', () => {
      it('accepts them', () => {
        const experimentIds = Array.from({ length: 10 }, (_, i) => `exp-${i}`);
        expect(COMPARE_EXPERIMENTS_ROUTE.bodySchema.safeParse({ experimentIds }).success).toBe(true);
      });
    });

    describe('when the body is invalid', () => {
      it('rejects fewer than two experiment ids', () => {
        expect(COMPARE_EXPERIMENTS_ROUTE.bodySchema.safeParse({ experimentIds: ['a'] }).success).toBe(false);
      });

      it('rejects more than ten experiment ids', () => {
        const experimentIds = Array.from({ length: 11 }, (_, i) => `exp-${i}`);
        expect(COMPARE_EXPERIMENTS_ROUTE.bodySchema.safeParse({ experimentIds }).success).toBe(false);
      });

      it('rejects a baselineId that is not one of experimentIds', () => {
        expect(
          COMPARE_EXPERIMENTS_ROUTE.bodySchema.safeParse({ experimentIds: ['a', 'b'], baselineId: 'c' }).success,
        ).toBe(false);
      });
    });

    describe('when an older client sends experimentIdA/experimentIdB', () => {
      it('compares them with experimentIdA as the baseline', () => {
        expect(COMPARE_EXPERIMENTS_ROUTE.bodySchema.parse({ experimentIdA: 'a', experimentIdB: 'b' })).toEqual({
          experimentIds: ['a', 'b'],
          baselineId: 'a',
        });
      });
    });

    describe('when the caller sets an organization or project', () => {
      it('reports an experiment outside that organization as not found', async () => {
        const own = await mastra.datasets.create({ name: 'own', organizationId: 'org_a' });
        const foreign = await mastra.datasets.create({ name: 'foreign', organizationId: 'org_b' });
        const ownItem = await own.addItem({ input: { q: 'q1' } });
        const foreignItem = await foreign.addItem({ input: { q: 'q1' } });
        const ownId = await createExperimentWithOutput(own.id, ownItem.id, 'own-output');
        const foreignId = await createExperimentWithOutput(foreign.id, foreignItem.id, 'secret-output');

        const error = await COMPARE_EXPERIMENTS_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: own.id,
          experimentIds: [ownId, foreignId],
          organizationId: 'org_a',
        } as any).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(HTTPException);
        expect(error).toMatchObject({ status: 404 });
        expect(JSON.stringify(error)).not.toContain('secret-output');
      });

      it('refuses the comparison when core does not enforce tenancy, and still compares with no scope', async () => {
        const dataset = await mastra.datasets.create({
          name: 'Compare DS',
          organizationId: 'org_a',
          projectId: 'proj_1',
        });
        const item = await dataset.addItem({ input: { q: 'q1' } });
        const ids = [
          await createExperimentWithOutput(dataset.id, item.id, 'one'),
          await createExperimentWithOutput(dataset.id, item.id, 'two'),
        ];

        coreFeatures.delete('experiment-comparison-tenancy');
        try {
          for (const scope of [{ organizationId: 'org_a' }, { projectId: 'proj_1' }]) {
            const refused = await COMPARE_EXPERIMENTS_ROUTE.handler({
              ...createTestServerContext({ mastra }),
              datasetId: dataset.id,
              experimentIds: ids,
              ...scope,
            } as any).catch((caught: unknown) => caught);

            expect(refused).toBeInstanceOf(HTTPException);
            expect(refused).toMatchObject({
              status: 501,
              message: expect.stringContaining('Scoped experiment comparison requires a newer @mastra/core'),
            });
            expect(refused).not.toHaveProperty('items');
          }

          const unscoped = (await COMPARE_EXPERIMENTS_ROUTE.handler({
            ...createTestServerContext({ mastra }),
            datasetId: dataset.id,
            experimentIds: ids,
          } as any)) as { items: unknown[] };

          expect(unscoped.items).toHaveLength(1);
        } finally {
          coreFeatures.add('experiment-comparison-tenancy');
        }
      });
    });
  });

  describe('Ordering', () => {
    it('parses bracket-notation orderBy (JSON string from normalizeQueryParams) for datasets', () => {
      const parsed = listDatasetsQuerySchema.parse({ orderBy: JSON.stringify({ field: 'name', direction: 'ASC' }) });
      expect(parsed.orderBy).toEqual({ field: 'name', direction: 'ASC' });
    });

    it('rejects unknown orderBy fields for datasets', () => {
      expect(() =>
        listDatasetsQuerySchema.parse({ orderBy: JSON.stringify({ field: 'metadata', direction: 'ASC' }) }),
      ).toThrow();
    });

    it('rejects malformed orderBy JSON instead of silently dropping it', () => {
      expect(() => listDatasetsQuerySchema.parse({ orderBy: '{not json' })).toThrow();
    });

    it('accepts orderBy fields per list', () => {
      expect(listItemsQuerySchema.parse({ orderBy: { field: 'updatedAt', direction: 'ASC' } }).orderBy).toEqual({
        field: 'updatedAt',
        direction: 'ASC',
      });
      expect(listExperimentsQuerySchema.parse({ orderBy: { field: 'status', direction: 'DESC' } }).orderBy).toEqual({
        field: 'status',
        direction: 'DESC',
      });
      expect(
        listExperimentResultsQuerySchema.parse({ orderBy: { field: 'startedAt', direction: 'DESC' } }).orderBy,
      ).toEqual({ field: 'startedAt', direction: 'DESC' });
      expect(() => listItemsQuerySchema.parse({ orderBy: { field: 'name' } })).toThrow();
    });

    it('forwards orderBy when listing datasets', async () => {
      const list = vi.spyOn(mastra.datasets, 'list').mockResolvedValue({
        datasets: [],
        pagination: { total: 0, page: 0, perPage: 10, hasMore: false },
      } as any);

      await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        orderBy: { field: 'name', direction: 'ASC' },
      } as any);

      expect(list).toHaveBeenCalledWith({
        page: 0,
        perPage: 10,
        filters: undefined,
        orderBy: { field: 'name', direction: 'ASC' },
      });
    });

    it('forwards orderBy when listing items, experiments and results', async () => {
      const listItems = vi.fn().mockResolvedValue({ items: [], pagination: {} });
      const listExperiments = vi.fn().mockResolvedValue({ experiments: [], pagination: {} });
      const listExperimentResults = vi.fn().mockResolvedValue({ results: [], pagination: {} });
      const getExperiment = vi.fn().mockResolvedValue({ id: 'exp-1', datasetId: 'dataset-1' });
      vi.spyOn(mastra.datasets, 'get').mockResolvedValue({
        listItems,
        listExperiments,
        listExperimentResults,
        getExperiment,
      } as any);
      const ctx = createTestServerContext({ mastra });

      await LIST_ITEMS_ROUTE.handler({
        ...ctx,
        datasetId: 'dataset-1',
        orderBy: { field: 'updatedAt', direction: 'ASC' },
      } as any);
      expect(listItems).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { field: 'updatedAt', direction: 'ASC' } }),
      );

      await LIST_EXPERIMENTS_ROUTE.handler({
        ...ctx,
        datasetId: 'dataset-1',
        orderBy: { field: 'status', direction: 'DESC' },
      } as any);
      expect(listExperiments).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { field: 'status', direction: 'DESC' } }),
      );

      await LIST_EXPERIMENT_RESULTS_ROUTE.handler({
        ...ctx,
        datasetId: 'dataset-1',
        experimentId: 'exp-1',
        orderBy: { field: 'startedAt', direction: 'DESC' },
      } as any);
      expect(listExperimentResults).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { field: 'startedAt', direction: 'DESC' } }),
      );

      const experimentsStore = await mockStorage.getStore('experiments');
      const storeList = vi.spyOn(experimentsStore!, 'listExperiments');
      await LIST_ALL_EXPERIMENTS_ROUTE.handler({
        ...ctx,
        orderBy: { field: 'createdAt', direction: 'ASC' },
      } as any);
      expect(storeList).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: { field: 'createdAt', direction: 'ASC' } }),
      );
    });
  });

  describe('Experiment routes', () => {
    const grouping = {
      experimentSetId: 'set-1',
      comparisonId: 'comparison-1',
      variantId: 'variant-1',
      trialIndex: 0,
      targetType: 'agent',
      targetId: 'agent-1',
    };

    it('forwards grouping filters when listing all experiments', async () => {
      const experimentsStore = await mockStorage.getStore('experiments');
      const listExperiments = vi.spyOn(experimentsStore!, 'listExperiments');

      await LIST_ALL_EXPERIMENTS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        page: 2,
        perPage: 15,
        ...grouping,
      } as any);

      expect(listExperiments).toHaveBeenCalledWith({
        ...grouping,
        pagination: { page: 2, perPage: 15 },
      });
    });

    it('forwards grouping filters when listing dataset experiments', async () => {
      const listExperiments = vi.fn().mockResolvedValue({
        experiments: [],
        pagination: { total: 0, page: 1, perPage: 12, hasMore: false },
      });
      vi.spyOn(mastra.datasets, 'get').mockResolvedValue({ listExperiments } as any);

      await LIST_EXPERIMENTS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: 'dataset-1',
        page: 1,
        perPage: 12,
        ...grouping,
      } as any);

      expect(listExperiments).toHaveBeenCalledWith({ page: 1, perPage: 12, ...grouping });
    });

    it('forwards provenance and grouping when triggering an experiment', async () => {
      const startExperimentAsync = vi.fn().mockResolvedValue({
        experimentId: 'experiment-1',
        status: 'pending',
        totalItems: 3,
      });
      vi.spyOn(mastra.datasets, 'get').mockResolvedValue({ startExperimentAsync } as any);
      const provenance = {
        source: 'github',
        sourceId: 'mastra-ai/mastra',
        sourceVersion: 'abc123',
        metadata: { pullRequest: 20645 },
      };

      await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: 'dataset-1',
        targetType: 'agent',
        targetId: 'agent-1',
        provenance,
        grouping,
      } as any);

      expect(startExperimentAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          targetType: 'agent',
          targetId: 'agent-1',
          provenance,
          grouping,
        }),
      );
    });

    it('accepts trial index 0', () => {
      expect(listExperimentsQuerySchema.safeParse({ trialIndex: 0 }).success).toBe(true);
      expect(
        triggerExperimentBodySchema.safeParse({
          targetType: 'agent',
          targetId: 'agent-1',
          grouping: { trialIndex: 0 },
        }).success,
      ).toBe(true);
    });

    it.each([-1, 1.5])('rejects invalid trial index %s', trialIndex => {
      expect(listExperimentsQuerySchema.safeParse({ trialIndex }).success).toBe(false);
      expect(
        triggerExperimentBodySchema.safeParse({
          targetType: 'agent',
          targetId: 'agent-1',
          grouping: { trialIndex },
        }).success,
      ).toBe(false);
    });
  });

  describe('Caller-driven experiment routes', () => {
    async function setupDatasetWithItems() {
      const dataset = await mastra.datasets.create({ name: 'Caller-driven DS' });
      const item1 = await dataset.addItem({ input: { q: 'q1' }, groundTruth: 'a1' });
      const item2 = await dataset.addItem({ input: { q: 'q2' }, groundTruth: 'a2' });
      return { dataset, item1, item2 };
    }

    it('runs the full ingestion lifecycle: create, submit, finalize', async () => {
      const { dataset, item1, item2 } = await setupDatasetWithItems();

      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
        name: 'temporal-run',
      } as any)) as any;

      expect(created.status).toBe('running');
      expect(created.totalItems).toBe(2);

      await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
        output: { a: 'ok' },
      } as any);
      await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item2.id,
        error: { message: 'boom' },
      } as any);

      const finalized = (await FINALIZE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
      } as any)) as any;

      expect(finalized.status).toBe('completed');
      expect(finalized.succeededCount).toBe(1);
      expect(finalized.failedCount).toBe(1);
      expect(finalized.skippedCount).toBe(0);

      const listed = (await LIST_EXPERIMENT_RESULTS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        page: 0,
        perPage: 10,
      } as any)) as any;
      expect(listed.results).toHaveLength(2);
    });

    it('rejects updating a result through a dataset the experiment does not belong to', async () => {
      const { dataset, item1 } = await setupDatasetWithItems();
      const other = await mastra.datasets.create({ name: 'Other DS' });
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;
      const submitted = (await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
        output: { a: 'ok' },
      } as any)) as any;

      await expect(
        UPDATE_EXPERIMENT_RESULT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: other.id,
          experimentId: created.experimentId,
          resultId: submitted.id,
          tags: ['forged'],
        } as any),
      ).rejects.toMatchObject({ status: 404 });

      const listed = (await LIST_EXPERIMENT_RESULTS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        page: 0,
        perPage: 10,
      } as any)) as any;
      expect(listed.results[0].tags ?? []).not.toContain('forged');
    });

    it('attaches the experiment targetType to returned results', async () => {
      const { dataset, item1 } = await setupDatasetWithItems();
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;

      const submitted = (await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
        output: { a: 'ok' },
      } as any)) as any;
      expect(submitted.targetType).toBeNull();

      const patched = (await UPDATE_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        resultId: submitted.id,
        tags: ['a'],
      } as any)) as any;
      expect(patched.targetType).toBeNull();

      const listed = (await LIST_EXPERIMENT_RESULTS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        page: 0,
        perPage: 10,
      } as any)) as any;
      expect(listed.results[0].targetType).toBeNull();
      expect(listed.results[0].output).toEqual({ a: 'ok' });
      expect(experimentResultResponseSchema.safeParse(listed.results[0]).success).toBe(true);
    });

    it('accepts agent output, including legacy empty errors, in the response schema', () => {
      const base = {
        id: 'r1',
        experimentId: 'e1',
        itemId: 'i1',
        itemDatasetVersion: 1,
        input: 'hi',
        groundTruth: null,
        error: null,
        startedAt: new Date(),
        completedAt: new Date(),
        retryCount: 0,
        traceId: null,
        toolMockReport: null,
        createdAt: new Date(),
      };
      const parsed = experimentResultResponseSchema.parse({
        ...base,
        targetType: 'agent',
        output: { text: 'hello', toolCalls: [{ type: 'tool-call' }], usage: { inputTokens: 1 }, error: {} },
      });
      expect(parsed.targetType === 'agent' && parsed.output?.text).toBe('hello');
      expect(
        experimentResultResponseSchema.safeParse({ ...base, targetType: 'agent', output: { text: 42 } }).success,
      ).toBe(false);
    });

    it('filters listed results by tags (all must match)', async () => {
      const { dataset, item1, item2 } = await setupDatasetWithItems();
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;

      const r1 = (await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
        output: { a: 'ok' },
      } as any)) as any;
      const r2 = (await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item2.id,
        output: { a: 'ok' },
      } as any)) as any;

      await UPDATE_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        resultId: r1.id,
        tags: ['a'],
      } as any);
      await UPDATE_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        resultId: r2.id,
        tags: ['a', 'b'],
      } as any);

      const list = async (tags?: string[]) =>
        (await LIST_EXPERIMENT_RESULTS_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: created.experimentId,
          page: 0,
          perPage: 10,
          tags,
        } as any)) as any;

      const both = await list(['a', 'b']);
      expect(both.results.map((r: any) => r.id)).toEqual([r2.id]);
      expect(both.pagination.total).toBe(1);

      const onlyA = await list(['a']);
      expect(onlyA.results).toHaveLength(2);

      const all = await list();
      expect(all.results).toHaveLength(2);
    });

    it('filters listed results by review status', async () => {
      const { dataset, item1, item2 } = await setupDatasetWithItems();
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;

      const flagged = (await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
        output: { a: 'ok' },
      } as any)) as any;
      await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item2.id,
        output: { a: 'ok' },
      } as any);

      await UPDATE_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        resultId: flagged.id,
        status: 'needs-review',
      } as any);

      const list = async (status?: string) =>
        (await LIST_EXPERIMENT_RESULTS_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: created.experimentId,
          page: 0,
          perPage: 10,
          status,
        } as any)) as any;

      const needsReview = await list('needs-review');
      expect(needsReview.results.map((r: any) => r.id)).toEqual([flagged.id]);
      expect(needsReview.pagination.total).toBe(1);

      expect((await list('complete')).results).toEqual([]);
      expect((await list()).results).toHaveLength(2);
      expect(listExperimentResultsQuerySchema.safeParse({ status: 'flagged' }).success).toBe(false);
    });

    it('listExperimentResultsQuerySchema coerces a single tag string into an array', () => {
      expect(listExperimentResultsQuerySchema.parse({ tags: 'a' }).tags).toEqual(['a']);
      expect(listExperimentResultsQuerySchema.parse({ tags: ['a', 'b'] }).tags).toEqual(['a', 'b']);
      expect(listExperimentResultsQuerySchema.parse({}).tags).toBeUndefined();
    });

    it('listExperimentResultsQuerySchema treats blank tags as no filter', () => {
      expect(listExperimentResultsQuerySchema.parse({ tags: '' }).tags).toBeUndefined();
      expect(listExperimentResultsQuerySchema.parse({ tags: ['', ''] }).tags).toBeUndefined();
      expect(listExperimentResultsQuerySchema.parse({ tags: ['a', '', 'b'] }).tags).toEqual(['a', 'b']);
    });

    it('create is idempotent on a caller-supplied id', async () => {
      const { dataset } = await setupDatasetWithItems();

      const first = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
        id: 'wf-run-1',
      } as any)) as any;
      const second = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
        id: 'wf-run-1',
      } as any)) as any;

      expect(second.experimentId).toBe(first.experimentId);
    });

    it('retried submissions converge on a single row', async () => {
      const { dataset, item1 } = await setupDatasetWithItems();
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;

      const first = (await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
        output: 'v1',
      } as any)) as any;
      const second = (await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
        output: 'v2',
      } as any)) as any;

      expect(second.id).toBe(first.id);
      expect(second.output).toBe('v2');
    });

    it('rejects submissions to an experiment that has a target with 400', async () => {
      const { dataset, item1 } = await setupDatasetWithItems();
      const experimentsStore = await mockStorage.getStore('experiments');
      const native = await experimentsStore!.createExperiment({
        datasetId: dataset.id,
        datasetVersion: 1,
        targetType: 'agent',
        targetId: 'agent-1',
        totalItems: 2,
      });

      await expect(
        SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: native.id,
          itemId: item1.id,
          output: 'x',
        } as any),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('rejects submissions after finalization with 409', async () => {
      const { dataset, item1, item2 } = await setupDatasetWithItems();
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;
      await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
        output: 'x',
      } as any);
      await FINALIZE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
      } as any);

      await expect(
        SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: created.experimentId,
          itemId: item2.id,
          output: 'y',
        } as any),
      ).rejects.toMatchObject({ status: 409 });
    });

    it('runs one item server-side via the run-item route and upserts the row', async () => {
      const agent = new Agent({ id: 'run-agent', name: 'run-agent', instructions: 'test', model: {} as any });
      vi.spyOn(agent, 'getModel').mockResolvedValue({ specificationVersion: 'v2' } as any);
      vi.spyOn(agent, 'generate').mockResolvedValue({ text: 'agent answer' } as any);
      mastra = new Mastra({ logger: false, storage: mockStorage, agents: { 'run-agent': agent } });

      const { dataset, item1 } = await setupDatasetWithItems();
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
        targetType: 'agent',
        targetId: 'run-agent',
      } as any)) as any;

      const first = (await RUN_EXPERIMENT_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
      } as any)) as any;
      expect(first.result.output?.text).toBe('agent answer');
      expect(first.result.error).toBeNull();
      expect(first.result.targetType).toBe('agent');

      const listed = (await LIST_EXPERIMENT_RESULTS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        page: 0,
        perPage: 10,
      } as any)) as any;
      expect(listed.results[0].targetType).toBe('agent');
      expect(experimentResultResponseSchema.safeParse(listed.results[0]).success).toBe(true);

      // A retried call converges on the same row.
      const second = (await RUN_EXPERIMENT_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item1.id,
      } as any)) as any;
      expect(second.result.id).toBe(first.result.id);

      const finalized = (await FINALIZE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
      } as any)) as any;
      expect(finalized.succeededCount).toBe(1);
      expect(finalized.skippedCount).toBe(1);
    });

    describe('multi-turn items', () => {
      /** A model that answers every call with `re: <last user message>`. */
      function echoModel() {
        const lastUserText = (prompt: { role: string; content: unknown }[]) => {
          const content = [...prompt].reverse().find(message => message.role === 'user')?.content;
          return Array.isArray(content) ? content.map(part => part.text ?? '').join('') : String(content ?? '');
        };
        return {
          specificationVersion: 'v2',
          provider: 'test',
          modelId: 'echo',
          supportedUrls: {},
          doGenerate: async ({ prompt }: { prompt: { role: string; content: unknown }[] }) => ({
            content: [{ type: 'text', text: `re: ${lastUserText(prompt)}` }],
            finishReason: 'stop',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            warnings: [],
          }),
          doStream: async ({ prompt }: { prompt: { role: string; content: unknown }[] }) => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: 'stream-start', warnings: [] });
                controller.enqueue({ type: 'text-start', id: 'text' });
                controller.enqueue({ type: 'text-delta', id: 'text', delta: `re: ${lastUserText(prompt)}` });
                controller.enqueue({ type: 'text-end', id: 'text' });
                controller.enqueue({
                  type: 'finish',
                  finishReason: 'stop',
                  usage: { inputTokens: 1, outputTokens: 1 },
                });
                controller.close();
              },
            }),
          }),
        } as any;
      }

      async function multiTurnExperiment(input: unknown) {
        const storage = new InMemoryStore();
        const agent = new Agent({
          id: 'support-agent',
          name: 'support-agent',
          instructions: 'You help customers.',
          model: echoModel(),
          memory: new MockMemory({ storage }),
        });
        mastra = new Mastra({ logger: false, storage, agents: { 'support-agent': agent } });
        const dataset = await mastra.datasets.create({ name: 'conversations' });
        const item = await dataset.addItem({ input });
        const { experimentId } = await dataset.createExperiment({ targetType: 'agent', targetId: 'support-agent' });
        return { datasetId: dataset.id, experimentId, itemId: item.id };
      }

      it('runs every turn of a multi-turn item and returns each reply', async () => {
        const ids = await multiTurnExperiment({
          version: 1,
          turns: [{ input: 'I want to cancel my order' }, { input: 'It is 4521' }],
        });

        const response = await invokeRoute(RUN_EXPERIMENT_ITEM_ROUTE, {
          mastra,
          requestContext: new RequestContext(),
          pathParams: ids,
          body: {},
        });

        expect(response.status).toBe(200);
        const { result } = response.body as { result: { output: unknown; error: unknown } };
        expect(result.error).toBeNull();
        expect(result.output).toMatchObject({
          version: 1,
          turns: [
            { input: 'I want to cancel my order', output: { text: 're: I want to cancel my order' } },
            { input: 'It is 4521', output: { text: 're: It is 4521' } },
          ],
        });
        expect(experimentResultResponseSchema.safeParse(result).success).toBe(true);
      });

      it('records an item that breaks the turns contract as a failed result, without running the agent', async () => {
        const ids = await multiTurnExperiment({ version: 2, turns: [{ input: 'Hello' }] });

        const response = await invokeRoute(RUN_EXPERIMENT_ITEM_ROUTE, {
          mastra,
          requestContext: new RequestContext(),
          pathParams: ids,
          body: {},
        });

        expect(response.status).toBe(200);
        const { result } = response.body as { result: { output: unknown; error: { code?: string; message: string } } };
        expect(result.output).toBeNull();
        expect(result.error).toMatchObject({ code: EXPERIMENT_TURNS_INVALID });
        expect(result.error.message).toMatch(/supports version 1/);
      });

      // Clients (client-js route types, the API CLI, OpenAPI) are generated from this schema.
      it('publishes the multi-turn output shape in the run-item response contract', () => {
        const published = schemaToJsonSchema(RUN_EXPERIMENT_ITEM_ROUTE.responseSchema!);

        // An agent result's output can be a conversation: a list of turns, each holding a single-turn output.
        const turns = findPropertySchema(published, 'turns', published) as { type?: string; items?: unknown };
        expect(turns?.type).toBe('array');
        const turnOutput = findPropertySchema(turns.items, 'output', published) as { properties?: object };
        expect(Object.keys(turnOutput?.properties ?? {})).toEqual(expect.arrayContaining(['text', 'toolCalls']));
      });
    });

    it('rejects run-item on a target-less experiment with 400', async () => {
      const { dataset, item1 } = await setupDatasetWithItems();
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;

      await expect(
        RUN_EXPERIMENT_ITEM_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: created.experimentId,
          itemId: item1.id,
        } as any),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('rejects create-only experiments with an unknown target with 404', async () => {
      const { dataset } = await setupDatasetWithItems();
      await expect(
        TRIGGER_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          start: false,
          targetType: 'agent',
          targetId: 'missing-agent',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('rejects start without a target with 400', async () => {
      const { dataset } = await setupDatasetWithItems();
      await expect(
        TRIGGER_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
        } as any),
      ).rejects.toMatchObject({ status: 400 });
    });

    it('rejects unknown item ids with 404', async () => {
      const { dataset } = await setupDatasetWithItems();
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;

      await expect(
        SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: created.experimentId,
          itemId: 'missing-item',
          output: 'x',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('LIST_DATASETS_ROUTE', () => {
    it('filters datasets by targetType and targetIds', async () => {
      await mastra.datasets.create({ name: 'Agent A', targetType: 'agent', targetIds: ['agent-a'] });
      await mastra.datasets.create({ name: 'Agent B', targetType: 'agent', targetIds: ['agent-b'] });
      await mastra.datasets.create({ name: 'Workflow A', targetType: 'workflow', targetIds: ['agent-a'] });
      await mastra.datasets.create({ name: 'Untyped' });

      const byType = await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        targetType: 'agent',
      } as any);
      expect(byType.datasets.map((d: any) => d.name).sort()).toEqual(['Agent A', 'Agent B']);

      const byTypeAndId = await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        targetType: 'agent',
        targetIds: ['agent-a'],
      } as any);
      expect(byTypeAndId.datasets.map((d: any) => d.name)).toEqual(['Agent A']);
    });

    describe('when datasetIds is given', () => {
      it('returns exactly those datasets on one page, even past the default page size', async () => {
        const created = [];
        for (let i = 0; i < 12; i++) {
          created.push(await mastra.datasets.create({ name: `Dataset ${i + 1}` }));
        }
        // The two oldest datasets are not on the default first page.
        const oldest = [created[0]!.id, created[1]!.id];

        const result = await LIST_DATASETS_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          page: 3,
          perPage: 1,
          datasetIds: [...oldest, 'missing-id'],
        } as any);

        expect(result.datasets.map((d: any) => d.name).sort()).toEqual(['Dataset 1', 'Dataset 2']);
        expect(result.pagination).toMatchObject({ total: 2, page: 0, perPage: false, hasMore: false });
      });

      it('accepts a single id or repeated ids from the query string', () => {
        expect(listDatasetsQuerySchema.parse({ datasetIds: 'ds-1' }).datasetIds).toEqual(['ds-1']);
        expect(listDatasetsQuerySchema.parse({ datasetIds: ['ds-1', 'ds-2'] }).datasetIds).toEqual(['ds-1', 'ds-2']);
        expect(listDatasetsQuerySchema.parse({ datasetIds: [''] }).datasetIds).toEqual([]);
        expect(listDatasetsQuerySchema.parse({}).datasetIds).toBeUndefined();
      });

      it('returns no datasets for a blank datasetIds value', async () => {
        await mastra.datasets.create({ name: 'Dataset 1' });
        const { datasetIds } = listDatasetsQuerySchema.parse({ datasetIds: '' });

        const result = await LIST_DATASETS_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetIds,
        } as any);

        expect(result.datasets).toHaveLength(0);
        expect(result.pagination.total).toBe(0);
      });

      it('rejects more than 100 ids', () => {
        const datasetIds = Array.from({ length: 101 }, (_, i) => `ds-${i}`);
        expect(() => listDatasetsQuerySchema.parse({ datasetIds })).toThrow();
      });
    });

    it('does not pass filters when no target params are given', async () => {
      const list = vi.spyOn(mastra.datasets, 'list');

      await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        page: 0,
        perPage: 10,
      });

      expect(list).toHaveBeenCalledWith({ page: 0, perPage: 10, filters: undefined });
    });

    it('should respect explicit perPage parameter larger than the default', async () => {
      for (let i = 0; i < 15; i++) {
        await mastra.datasets.create({ name: `Dataset ${i + 1}` });
      }

      const result = await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        page: 0,
        perPage: 15,
      });

      expect(result.datasets).toHaveLength(15);
      expect(result.pagination.hasMore).toBe(false);
    });

    it('should return all datasets when fewer than the default page size exist', async () => {
      for (let i = 0; i < 5; i++) {
        await mastra.datasets.create({ name: `Dataset ${i + 1}` });
      }

      const result = await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
      });

      expect(result.datasets).toHaveLength(5);
      expect(result.pagination.hasMore).toBe(false);
    });

    it('should paginate correctly across pages using the default perPage of 10', async () => {
      for (let i = 0; i < 25; i++) {
        await mastra.datasets.create({ name: `Dataset ${i + 1}` });
      }

      const page0 = await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        page: 0,
      });

      expect(page0.datasets).toHaveLength(10);
      expect(page0.pagination.hasMore).toBe(true);

      const page1 = await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        page: 1,
      });

      expect(page1.datasets).toHaveLength(10);
      expect(page1.pagination.hasMore).toBe(true);

      const page2 = await LIST_DATASETS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        page: 2,
      });

      expect(page2.datasets).toHaveLength(5);
      expect(page2.pagination.hasMore).toBe(false);
    });
  });

  describe('GET_DATASET_ROUTE tenancy', () => {
    it('returns the dataset when tenancy matches', async () => {
      const created = await mastra.datasets.create({
        name: 'Org-A DS',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const result = (await GET_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_a',
        projectId: 'proj_1',
      } as any)) as any;

      expect(result?.id).toBe(created.id);
    });

    it('returns 404 when organizationId does not match (no info leak)', async () => {
      const created = await mastra.datasets.create({
        name: 'Org-A DS',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const err = await GET_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_b',
      } as any).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(HTTPException);
      expect((err as HTTPException).status).toBe(404);
    });

    it('returns 404 when projectId does not match', async () => {
      const created = await mastra.datasets.create({
        name: 'Org-A DS',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const err = await GET_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_a',
        projectId: 'proj_2',
      } as any).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(HTTPException);
      expect((err as HTTPException).status).toBe(404);
    });
  });

  describe('UPDATE_DATASET_ROUTE tenancy', () => {
    it('updates when tenancy matches', async () => {
      const created = await mastra.datasets.create({
        name: 'Before',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const result = (await UPDATE_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_a',
        projectId: 'proj_1',
        name: 'After',
      } as any)) as any;

      expect(result.name).toBe('After');
    });

    it('rejects update with 404 when organizationId does not match', async () => {
      const created = await mastra.datasets.create({
        name: 'Before',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const err = await UPDATE_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_b',
        name: 'After',
      } as any).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(HTTPException);
      expect((err as HTTPException).status).toBe(404);

      // dataset unchanged
      const untouched = await mastra.datasets.get({ id: created.id });
      const details = await untouched.getDetails();
      expect(details.name).toBe('Before');
    });

    it('rejects update with 404 when projectId does not match', async () => {
      const created = await mastra.datasets.create({
        name: 'Before',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const err = await UPDATE_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_a',
        projectId: 'proj_2',
        name: 'After',
      } as any).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(HTTPException);
      expect((err as HTTPException).status).toBe(404);

      const untouched = await mastra.datasets.get({ id: created.id });
      const details = await untouched.getDetails();
      expect(details.name).toBe('Before');
    });
  });

  describe('DELETE_DATASET_ROUTE tenancy', () => {
    it('deletes when tenancy matches', async () => {
      const created = await mastra.datasets.create({
        name: 'To delete',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const result = (await DELETE_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_a',
        projectId: 'proj_1',
      } as any)) as any;

      expect(result.success).toBe(true);

      // gone
      await expect(mastra.datasets.get({ id: created.id }).then(d => d.getDetails())).rejects.toThrow();
    });

    it('silently no-ops delete when organizationId does not match and dataset remains', async () => {
      const created = await mastra.datasets.create({
        name: 'Guarded',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      // Scoped delete on wrong tenant must NOT throw — silent no-op matches the
      // storage contract so cross-tenant existence is not leaked via error
      // timing or status.
      const result = (await DELETE_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_b',
      } as any)) as any;

      expect(result.success).toBe(true);

      // dataset survives untouched
      const survivor = await mastra.datasets.get({ id: created.id });
      const details = await survivor.getDetails();
      expect(details.id).toBe(created.id);
      expect(details.organizationId).toBe('org_a');
    });

    it('silently no-ops delete when projectId does not match and dataset remains', async () => {
      const created = await mastra.datasets.create({
        name: 'Guarded',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const result = (await DELETE_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: created.id,
        organizationId: 'org_a',
        projectId: 'proj_2',
      } as any)) as any;

      expect(result.success).toBe(true);

      const survivor = await mastra.datasets.get({ id: created.id });
      const details = await survivor.getDetails();
      expect(details.id).toBe(created.id);
      expect(details.projectId).toBe('proj_1');
    });
  });

  describe('DELETE_EXPERIMENT_ROUTE', () => {
    async function createExperimentWithResult(tenancy?: { organizationId?: string; projectId?: string }) {
      const dataset = await mastra.datasets.create({ name: 'Delete Experiment DS', ...tenancy });
      const item = await dataset.addItem({ input: { q: 'q1' }, groundTruth: 'a1' });
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;
      await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item.id,
        output: { a: 'ok' },
      } as any);
      return { dataset, experimentId: created.experimentId as string };
    }

    it('deletes an experiment and cascades its results', async () => {
      const { dataset, experimentId } = await createExperimentWithResult();
      const experimentsStore = (await mockStorage.getStore('experiments'))!;

      const result = (await DELETE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId,
      } as any)) as any;

      expect(result.success).toBe(true);
      expect(await experimentsStore.getExperimentById({ id: experimentId })).toBeNull();
      const { results } = await experimentsStore.listExperimentResults({
        experimentId,
        pagination: { page: 0, perPage: 10 },
      });
      expect(results).toHaveLength(0);
    });

    it('deletes an experiment when tenancy matches', async () => {
      const { dataset, experimentId } = await createExperimentWithResult({
        organizationId: 'org_a',
        projectId: 'proj_1',
      });
      const experimentsStore = (await mockStorage.getStore('experiments'))!;

      const result = (await DELETE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId,
        organizationId: 'org_a',
        projectId: 'proj_1',
      } as any)) as any;

      expect(result.success).toBe(true);
      expect(await experimentsStore.getExperimentById({ id: experimentId })).toBeNull();
    });

    it('returns 404 when tenancy does not match and leaves the experiment intact', async () => {
      const { dataset, experimentId } = await createExperimentWithResult({
        organizationId: 'org_a',
        projectId: 'proj_1',
      });
      const experimentsStore = (await mockStorage.getStore('experiments'))!;

      await expect(
        DELETE_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId,
          organizationId: 'org_b',
          projectId: 'proj_1',
        } as any),
      ).rejects.toMatchObject({ status: 404 });

      expect(await experimentsStore.getExperimentById({ id: experimentId })).not.toBeNull();
    });

    it('returns 404 when the experiment belongs to a different dataset and leaves it intact', async () => {
      const { experimentId } = await createExperimentWithResult();
      const otherDataset = await mastra.datasets.create({ name: 'Other DS' });
      const experimentsStore = (await mockStorage.getStore('experiments'))!;

      await expect(
        DELETE_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: otherDataset.id,
          experimentId,
        } as any),
      ).rejects.toMatchObject({ status: 404 });

      expect(await experimentsStore.getExperimentById({ id: experimentId })).not.toBeNull();
    });

    it('returns 404 for a nonexistent experiment', async () => {
      const dataset = await mastra.datasets.create({ name: 'Empty DS' });

      await expect(
        DELETE_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          experimentId: 'does-not-exist',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('GET_ANY_EXPERIMENT_ROUTE', () => {
    async function createExperiment(tenancy?: { organizationId?: string; projectId?: string }) {
      const dataset = await mastra.datasets.create({ name: 'Get Any Experiment DS', ...tenancy });
      await dataset.addItem({ input: { q: 'q1' } });
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;
      return { dataset, experimentId: created.experimentId as string };
    }

    it('returns an experiment with its datasetId without knowing the dataset', async () => {
      const { dataset, experimentId } = await createExperiment();

      const result = (await GET_ANY_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        experimentId,
      } as any)) as any;

      expect(result.id).toBe(experimentId);
      expect(result.datasetId).toBe(dataset.id);
    });

    it('returns an experiment orphaned by dataset deletion with a null datasetId', async () => {
      const { dataset, experimentId } = await createExperiment();
      await mastra.datasets.delete({ id: dataset.id });

      const result = (await GET_ANY_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        experimentId,
      } as any)) as any;

      expect(result.id).toBe(experimentId);
      expect(result.datasetId).toBeNull();
    });

    it('returns 404 for a nonexistent experiment', async () => {
      await expect(
        GET_ANY_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          experimentId: 'does-not-exist',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('returns the experiment when tenancy matches', async () => {
      const { experimentId } = await createExperiment({ organizationId: 'org_a', projectId: 'proj_1' });

      const result = (await GET_ANY_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        experimentId,
        organizationId: 'org_a',
        projectId: 'proj_1',
      } as any)) as any;

      expect(result.id).toBe(experimentId);
    });

    it('returns 404 when tenancy does not match', async () => {
      const { experimentId } = await createExperiment({ organizationId: 'org_a', projectId: 'proj_1' });

      await expect(
        GET_ANY_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          experimentId,
          organizationId: 'org_b',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('is registered after the review summary route so /experiments/review-summary is not shadowed', () => {
      const routes: readonly unknown[] = DATASETS_ROUTES;
      expect(routes.indexOf(EXPERIMENT_REVIEW_SUMMARY_ROUTE)).toBeGreaterThanOrEqual(0);
      expect(routes.indexOf(GET_ANY_EXPERIMENT_ROUTE)).toBeGreaterThan(routes.indexOf(EXPERIMENT_REVIEW_SUMMARY_ROUTE));
    });
  });

  describe('DELETE_ANY_EXPERIMENT_ROUTE', () => {
    it('deletes an experiment orphaned by dataset deletion', async () => {
      const dataset = await mastra.datasets.create({ name: 'Orphan Source DS' });
      await dataset.addItem({ input: { q: 'q1' } });
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;
      const experimentsStore = (await mockStorage.getStore('experiments'))!;

      // Deleting the dataset detaches its experiments (datasetId -> null).
      await mastra.datasets.delete({ id: dataset.id });
      const orphan = await experimentsStore.getExperimentById({ id: created.experimentId });
      expect(orphan).not.toBeNull();
      expect(orphan!.datasetId).toBeNull();

      const result = (await DELETE_ANY_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        experimentId: created.experimentId,
      } as any)) as any;

      expect(result.success).toBe(true);
      expect(await experimentsStore.getExperimentById({ id: created.experimentId })).toBeNull();
    });

    it('returns 404 for a nonexistent experiment on unscoped delete', async () => {
      await expect(
        DELETE_ANY_EXPERIMENT_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          experimentId: 'does-not-exist',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('silently no-ops when organizationId does not match and experiment remains', async () => {
      const dataset = await mastra.datasets.create({
        name: 'Tenant DS',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });
      await dataset.addItem({ input: { q: 'q1' } });
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;
      const experimentsStore = (await mockStorage.getStore('experiments'))!;

      const result = (await DELETE_ANY_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        experimentId: created.experimentId,
        organizationId: 'org_b',
      } as any)) as any;

      expect(result.success).toBe(true);
      expect(await experimentsStore.getExperimentById({ id: created.experimentId })).not.toBeNull();
    });
  });

  describe('experiment-deletion feature guard', () => {
    // The delete routes reach core through APIs newer than the `datasets`
    // feature itself. Without this guard an older core produces a 500 from
    // "deleteExperiment is not a function", or silently skips the trace
    // cascade; the guard reports the skew as a 501 instead.
    beforeEach(() => {
      coreFeatures.delete('experiment-deletion');
      return () => {
        coreFeatures.add('experiment-deletion');
      };
    });

    it('returns 501 from the top-level route when core lacks experiment deletion', async () => {
      const error = await DELETE_ANY_EXPERIMENT_ROUTE.handler({
        mastra,
        experimentId: 'any-experiment',
      } as any).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(501);
      expect((error as HTTPException).message).toContain('Experiment deletion requires a newer @mastra/core');
    });

    it('returns 501 from the dataset-scoped route when core lacks experiment deletion', async () => {
      const error = await DELETE_EXPERIMENT_ROUTE.handler({
        mastra,
        datasetId: 'any-dataset',
        experimentId: 'any-experiment',
      } as any).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(501);
    });

    it('does not reach storage while the feature is unavailable', async () => {
      const getStorage = vi.spyOn(mastra, 'getStorage');

      await DELETE_ANY_EXPERIMENT_ROUTE.handler({ mastra, experimentId: 'any-experiment' } as any).catch(() => {});

      expect(getStorage).not.toHaveBeenCalled();
      getStorage.mockRestore();
    });
  });

  describe('experiment trace cascade', () => {
    async function seedTrace(traceId: string, overrides: Record<string, unknown> = {}) {
      const observabilityStore = (await mockStorage.getStore('observability'))!;
      await observabilityStore.batchCreateSpans({
        records: [
          {
            traceId,
            spanId: `${traceId}-root`,
            parentSpanId: null,
            name: 'experiment span',
            spanType: SpanType.GENERIC,
            entityType: null,
            entityId: null,
            entityName: null,
            userId: null,
            organizationId: null,
            resourceId: null,
            runId: null,
            sessionId: null,
            threadId: null,
            requestId: null,
            environment: null,
            source: null,
            serviceName: null,
            scope: null,
            attributes: null,
            metadata: null,
            tags: null,
            links: null,
            input: null,
            output: null,
            error: null,
            requestContext: null,
            isEvent: false,
            startedAt: new Date('2024-01-01T00:00:00Z'),
            endedAt: new Date('2024-01-01T00:01:00Z'),
            ...overrides,
          } as any,
        ],
      });
      return observabilityStore;
    }

    /** Experiment with one result that recorded `traceId`, plus a seeded trace. */
    async function createExperimentWithTrace(traceId: string, tenancy?: Record<string, string>) {
      const dataset = await mastra.datasets.create({ name: 'Trace Cascade DS', ...tenancy } as any);
      const item = await dataset.addItem({ input: { q: 'q1' } });
      const created = (await TRIGGER_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        start: false,
      } as any)) as any;
      await SUBMIT_EXPERIMENT_RESULT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId: created.experimentId,
        itemId: item.id,
        output: { a: 'ok' },
        traceId,
      } as any);
      const observabilityStore = await seedTrace(traceId, tenancy?.organizationId ? tenancy : {});
      return { dataset, experimentId: created.experimentId as string, observabilityStore };
    }

    it('deletes the experiment traces', async () => {
      const { dataset, experimentId, observabilityStore } = await createExperimentWithTrace('trace-cascade-1');
      expect(await observabilityStore.getTrace({ traceId: 'trace-cascade-1' })).not.toBeNull();

      await DELETE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId,
      } as any);

      expect(await observabilityStore.getTrace({ traceId: 'trace-cascade-1' })).toBeNull();
    });

    it('cascades trace-linked scores along with the trace', async () => {
      const { dataset, experimentId, observabilityStore } = await createExperimentWithTrace('trace-cascade-scores');
      await observabilityStore.createScore({
        score: {
          scoreId: 'score-linked-to-trace',
          traceId: 'trace-cascade-scores',
          spanId: 'trace-cascade-scores-root',
          scorerId: 'scorer-1',
          score: 1,
          timestamp: new Date('2024-01-01T00:00:00Z'),
        } as any,
      });

      await DELETE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId,
      } as any);

      expect(await observabilityStore.getTrace({ traceId: 'trace-cascade-scores' })).toBeNull();
      expect(await observabilityStore.getScoreById('score-linked-to-trace')).toBeNull();
    });

    it('leaves traces from other experiments untouched', async () => {
      const { dataset, experimentId, observabilityStore } = await createExperimentWithTrace('trace-cascade-mine');
      await createExperimentWithTrace('trace-cascade-theirs');

      await DELETE_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        experimentId,
      } as any);

      expect(await observabilityStore.getTrace({ traceId: 'trace-cascade-mine' })).toBeNull();
      expect(await observabilityStore.getTrace({ traceId: 'trace-cascade-theirs' })).not.toBeNull();
    });

    it('deletes traces for an orphaned experiment via the top-level route', async () => {
      const { dataset, experimentId, observabilityStore } = await createExperimentWithTrace('trace-cascade-orphan');
      await DELETE_DATASET_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
      } as any);

      await DELETE_ANY_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        experimentId,
      } as any);

      expect(await observabilityStore.getTrace({ traceId: 'trace-cascade-orphan' })).toBeNull();
    });

    it('keeps traces when a tenancy-scoped delete does not match the experiment', async () => {
      const { experimentId, observabilityStore } = await createExperimentWithTrace('trace-cascade-tenant', {
        organizationId: 'org_a',
        projectId: 'proj_1',
      });

      const result = (await DELETE_ANY_EXPERIMENT_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        experimentId,
        organizationId: 'org_b',
      } as any)) as any;

      expect(result.success).toBe(true);
      const experimentsStore = (await mockStorage.getStore('experiments'))!;
      expect(await experimentsStore.getExperimentById({ id: experimentId })).not.toBeNull();
      expect(await observabilityStore.getTrace({ traceId: 'trace-cascade-tenant' })).not.toBeNull();
    });
  });

  describe('item identity', () => {
    it('forwards externalId through single and batch insertion', async () => {
      const dataset = await mastra.datasets.create({ name: 'Identity DS' });

      const added = await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        externalId: 'single-item',
        input: { q: 'single' },
      } as any);
      const batch = await BATCH_INSERT_ITEMS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        items: [{ externalId: 'batch-item', input: { q: 'batch' } }],
      } as any);

      expect(added.externalId).toBe('single-item');
      expect(batch.items[0]?.externalId).toBe('batch-item');
    });

    it('maps incompatible externalId reuse to HTTP 409', async () => {
      const dataset = await mastra.datasets.create({ name: 'Conflict DS' });
      await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        externalId: 'item-1',
        input: { q: 'first' },
      } as any);

      const error = await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        externalId: 'item-1',
        input: { q: 'different' },
      } as any).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(409);
      expect((error as HTTPException).cause).toMatchObject({
        conflicts: [expect.objectContaining({ externalId: 'item-1', reason: 'payload_mismatch' })],
      });
    });

    it('maps an empty externalId to HTTP 400', async () => {
      const dataset = await mastra.datasets.create({ name: 'Invalid Identity DS' });
      const error = await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        externalId: '',
        input: { q: 'invalid' },
      } as any).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(400);
      expect((error as HTTPException).cause).toEqual({ field: 'externalId' });
    });

    it('maps circular dataset item payloads to HTTP 400', async () => {
      const dataset = await mastra.datasets.create({ name: 'Circular Payload DS' });
      const input: Record<string, unknown> = { q: 'cyclic' };
      input.self = input;

      const error = await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        input,
      } as any).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(400);
      expect((error as HTTPException).message).toContain('items[0].input.self references items[0].input');
    });

    it('maps lossy dataset item payloads to HTTP 400', async () => {
      const dataset = await mastra.datasets.create({ name: 'Lossy Payload DS' });

      const error = await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        input: { q: 'lossy', extra: undefined },
      } as any).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(400);
      expect((error as HTTPException).message).toContain('undefined value at items[0].input.extra');
    });

    it('persists caller request context entries instead of the live server RequestContext', async () => {
      const dataset = await mastra.datasets.create({ name: 'Request Context DS' });

      // Adapters merge the body's requestContext entries into the live server
      // RequestContext and pass that instance to the handler in place of the
      // body field. The handler must recover the caller entries (reserved
      // mastra__* keys excluded) rather than persisting the live instance.
      const serverContext = createTestServerContext({ mastra });
      serverContext.requestContext.set('locale', 'fr-FR');
      serverContext.requestContext.set('mastra__authMode', 'server');

      const added = await ADD_ITEM_ROUTE.handler({
        ...serverContext,
        datasetId: dataset.id,
        input: { q: 'ctx' },
      } as any);

      expect(added.requestContext).toEqual({ locale: 'fr-FR' });

      // An empty live RequestContext must not persist an empty object.
      const bare = await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        input: { q: 'no-ctx' },
      } as any);
      expect(bare.requestContext).toBeUndefined();
    });

    it('does not persist the signed-in user that auth writes into the request context', async () => {
      const dataset = await mastra.datasets.create({ name: 'Auth Context DS' });
      const user = { id: 'user-1', email: 'jane@example.com' };

      // Auth writes the user, permissions and roles under mastra__* keys and
      // under the legacy `user`, `userPermissions` and `userRoles` aliases.
      const signedInContext = () => {
        const serverContext = createTestServerContext({ mastra });
        serverContext.requestContext.set('mastra__user', user);
        serverContext.requestContext.set('user', user);
        serverContext.requestContext.set('mastra__userPermissions', ['*']);
        serverContext.requestContext.set('userPermissions', ['*']);
        serverContext.requestContext.set('mastra__userRoles', ['admin']);
        serverContext.requestContext.set('userRoles', ['admin']);
        return serverContext;
      };

      const addContext = signedInContext();
      addContext.requestContext.set('locale', 'fr-FR');
      const added = await ADD_ITEM_ROUTE.handler({
        ...addContext,
        datasetId: dataset.id,
        input: { q: 'auth' },
      } as any);
      expect(added.requestContext).toEqual({ locale: 'fr-FR' });

      // Editing only the input keeps the item's saved request context.
      const updated = await UPDATE_ITEM_ROUTE.handler({
        ...signedInContext(),
        datasetId: dataset.id,
        itemId: added.id,
        input: { q: 'auth edited' },
      } as any);
      expect(updated.requestContext).toEqual({ locale: 'fr-FR' });

      // Without auth, a caller's own `user` key is kept.
      const noAuthContext = createTestServerContext({ mastra });
      noAuthContext.requestContext.set('user', 'tester');
      const noAuth = await ADD_ITEM_ROUTE.handler({
        ...noAuthContext,
        datasetId: dataset.id,
        input: { q: 'no auth' },
      } as any);
      expect(noAuth.requestContext).toEqual({ user: 'tester' });
    });

    it('maps non-plain-object dataset item payloads to HTTP 400', async () => {
      const dataset = await mastra.datasets.create({ name: 'Non-Plain Payload DS' });

      const error = await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        input: { q: 'date', createdAt: new Date('2026-01-01T00:00:00Z') },
      } as any).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(400);
      expect((error as HTTPException).message).toContain('non-plain object (Date) at items[0].input.createdAt');
    });

    it('maps incompatible externalId reuse in a batch to HTTP 409', async () => {
      const dataset = await mastra.datasets.create({ name: 'Batch Conflict DS' });
      await BATCH_INSERT_ITEMS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        items: [{ externalId: 'item-1', input: { q: 'first' } }],
      } as any);

      const error = await BATCH_INSERT_ITEMS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        items: [{ externalId: 'item-1', input: { q: 'different' } }],
      } as any).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(409);
      expect((error as HTTPException).cause).toMatchObject({
        conflicts: [expect.objectContaining({ externalId: 'item-1', reason: 'payload_mismatch' })],
      });
    });

    it('maps an empty externalId in a batch to HTTP 400', async () => {
      const dataset = await mastra.datasets.create({ name: 'Batch Invalid Identity DS' });
      const error = await BATCH_INSERT_ITEMS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        items: [{ externalId: '', input: { q: 'invalid' } }],
      } as any).then(
        () => null,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(400);
      expect((error as HTTPException).cause).toEqual({ field: 'externalId' });
    });
  });

  describe('GET_ITEM_VERSION_ROUTE', () => {
    it('returns an unchanged item visible in a later dataset snapshot', async () => {
      const dataset = await mastra.datasets.create({ name: 'Versioned Item DS' });
      const itemA = await dataset.addItem({ input: { value: 'first' } });
      const itemB = await dataset.addItem({ input: { value: 'second' } });

      const fetched = (await GET_ITEM_VERSION_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: itemA.id,
        datasetVersion: itemB.datasetVersion,
      } as any)) as any;

      expect(fetched).toMatchObject({
        id: itemA.id,
        datasetVersion: itemA.datasetVersion,
        input: { value: 'first' },
      });
    });
  });

  describe('item tool mocks', () => {
    it('round-trips toolMocks and unmockedToolPolicy through add, get, and update', async () => {
      const dataset = await mastra.datasets.create({ name: 'Mocks DS' });
      const toolMocks = [
        { toolName: 'getWeather', args: { city: 'Seattle' }, output: { temp: 52 } },
        { toolName: 'getWeather', args: { city: 'Paris' }, output: { temp: 60 } },
      ];

      const added = (await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        input: { q: 'weather' },
        toolMocks,
        unmockedToolPolicy: 'deny',
      } as any)) as any;

      expect(added.toolMocks).toEqual(toolMocks);
      expect(added.unmockedToolPolicy).toBe('deny');

      const fetched = (await GET_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
      } as any)) as any;

      expect(fetched.toolMocks).toEqual(toolMocks);
      expect(fetched.unmockedToolPolicy).toBe('deny');

      // SCD-2: updating an unrelated field preserves tool mock settings
      const updated = (await UPDATE_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
        input: { q: 'updated' },
      } as any)) as any;

      expect(updated.toolMocks).toEqual(toolMocks);
      expect(updated.unmockedToolPolicy).toBe('deny');

      const replaced = (await UPDATE_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
        unmockedToolPolicy: 'allow',
      } as any)) as any;

      expect(replaced.unmockedToolPolicy).toBe('allow');
    });

    it('forwards unmockedToolPolicy through batch insertion', async () => {
      const dataset = await mastra.datasets.create({ name: 'Batch Policy DS' });

      const batch = (await BATCH_INSERT_ITEMS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        items: [{ input: { q: 'strict' }, unmockedToolPolicy: 'deny' }, { input: { q: 'default' } }],
      } as any)) as any;

      expect(batch.items[0]?.unmockedToolPolicy).toBe('deny');
      expect(batch.items[1]?.unmockedToolPolicy).toBeUndefined();

      const fetched = (await GET_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: batch.items[0].id,
      } as any)) as any;

      expect(fetched.unmockedToolPolicy).toBe('deny');
    });
  });

  describe('item scorer IDs', () => {
    it('round-trips scorerIds through single, batch, update, and version routes', async () => {
      const dataset = await mastra.datasets.create({ name: 'Scorer IDs DS' });
      const added = (await ADD_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        input: { q: 'score me' },
        scorerIds: ['quality', 'safety'],
      } as any)) as any;
      expect(added.scorerIds).toEqual(['quality', 'safety']);

      const fetched = (await GET_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
      } as any)) as any;
      expect(fetched.scorerIds).toEqual(['quality', 'safety']);

      const preserved = (await UPDATE_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
        input: { q: 'updated' },
      } as any)) as any;
      expect(preserved.scorerIds).toEqual(['quality', 'safety']);

      const replaced = (await UPDATE_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
        scorerIds: ['relevance'],
      } as any)) as any;
      expect(replaced.scorerIds).toEqual(['relevance']);

      const disabled = (await UPDATE_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
        scorerIds: [],
      } as any)) as any;
      expect(disabled.scorerIds).toEqual([]);

      const cleared = (await UPDATE_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
        scorerIds: null,
      } as any)) as any;
      expect(cleared.scorerIds).toBeUndefined();

      const history = (await LIST_ITEM_VERSIONS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
      } as any)) as any;
      expect(history.history.find((row: any) => row.datasetVersion === 1)?.scorerIds).toEqual(['quality', 'safety']);
      expect(history.history.find((row: any) => row.datasetVersion === 2)?.scorerIds).toEqual(['quality', 'safety']);
      expect(history.history.find((row: any) => row.datasetVersion === 3)?.scorerIds).toEqual(['relevance']);
      expect(history.history.find((row: any) => row.datasetVersion === 4)?.scorerIds).toEqual([]);
      expect(history.history.find((row: any) => row.datasetVersion === 5)?.scorerIds).toBeUndefined();

      const versionOne = (await GET_ITEM_VERSION_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: added.id,
        datasetVersion: 1,
      } as any)) as any;
      expect(versionOne.scorerIds).toEqual(['quality', 'safety']);

      const batch = (await BATCH_INSERT_ITEMS_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        items: [
          { input: { q: 'selected' }, scorerIds: ['quality'] },
          { input: { q: 'disabled' }, scorerIds: [] },
          { input: { q: 'inherited' } },
        ],
      } as any)) as any;
      const byInput = new Map(batch.items.map((item: any) => [item.input.q, item]));
      expect(byInput.get('selected')?.scorerIds).toEqual(['quality']);
      expect(byInput.get('disabled')?.scorerIds).toEqual([]);
      expect(byInput.get('inherited')?.scorerIds).toBeUndefined();
    });
  });

  describe('PURGE_ITEM_ROUTE', () => {
    it('returns 501 when dataset item purge is unavailable in core', async () => {
      coreFeatures.delete('dataset-item-purge');

      try {
        await expect(
          PURGE_ITEM_ROUTE.handler({
            ...createTestServerContext({ mastra }),
            datasetId: 'dataset-id',
            itemId: 'item-id',
          } as any),
        ).rejects.toMatchObject({
          status: 501,
          message: 'Dataset item purge requires a newer @mastra/core with dataset purge support.',
        });
      } finally {
        coreFeatures.add('dataset-item-purge');
      }
    });

    it('purges item history after the item has been soft deleted', async () => {
      const dataset = await mastra.datasets.create({ name: 'Purge route dataset' });
      const item = await dataset.addItem({
        input: { patient: 'Alice' },
        groundTruth: { diagnosis: 'private' },
        metadata: { note: 'private' },
      });
      await dataset.updateItem({ itemId: item.id, input: { patient: 'Bob' } });
      await dataset.deleteItem({ itemId: item.id });

      const result = await PURGE_ITEM_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        datasetId: dataset.id,
        itemId: item.id,
      } as any);

      expect(result).toEqual({ success: true });
      const history = await dataset.getItemHistory({ itemId: item.id });
      expect(history).toHaveLength(3);
      expect(history.every(row => row.input === null)).toBe(true);
      expect(history.every(row => row.metadata?.__purged === true)).toBe(true);
    });

    it('does not purge item or experiment data when tenancy does not match', async () => {
      const dataset = await mastra.datasets.create({
        name: 'Tenant-scoped purge dataset',
        organizationId: 'org_a',
        projectId: 'proj_1',
      });
      const item = await dataset.addItem({ input: { patient: 'Alice' } });
      const experimentsStore = await mockStorage.getStore('experiments');
      const experiment = await experimentsStore!.createExperiment({
        datasetId: dataset.id,
        datasetVersion: 1,
        targetType: 'agent',
        targetId: 'agent-1',
        totalItems: 1,
      });
      const experimentResult = await experimentsStore!.addExperimentResult({
        experimentId: experiment.id,
        itemId: item.id,
        itemDatasetVersion: 1,
        input: { patient: 'Alice' },
        output: { diagnosis: 'private' },
        groundTruth: null,
        error: null,
        startedAt: new Date(),
        completedAt: new Date(),
        retryCount: 0,
      });

      await expect(
        PURGE_ITEM_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          itemId: item.id,
          organizationId: 'org_b',
          projectId: 'proj_1',
        } as any),
      ).rejects.toMatchObject({ status: 404 });

      const history = await dataset.getItemHistory({ itemId: item.id });
      expect(history).toHaveLength(1);
      expect(history[0]?.input).toEqual({ patient: 'Alice' });
      const storedResult = await experimentsStore!.getExperimentResultById({ id: experimentResult.id });
      expect(storedResult?.input).toEqual({ patient: 'Alice' });
      expect(storedResult?.output).toEqual({ diagnosis: 'private' });
    });

    it('returns 404 when no item history exists', async () => {
      const dataset = await mastra.datasets.create({ name: 'Missing purge item dataset' });

      await expect(
        PURGE_ITEM_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          datasetId: dataset.id,
          itemId: 'missing-item',
        } as any),
      ).rejects.toMatchObject({ status: 404 });
    });
  });

  // Mastra Code's agent reads the live controller context, so it only runs inside a
  // controller session; datasets run it through an agent-controller target (#23245).
  describe('agent-controller targets', () => {
    function securedMastraWithController(seenModelIds: string[]) {
      const storage = new InMemoryStore();
      const agent = new Agent({
        id: 'code-agent',
        name: 'code-agent',
        instructions: ({ requestContext }) =>
          `State: ${JSON.stringify((requestContext.get('controller') as AgentControllerRequestContext<{}>).getState())}`,
        model: ({ requestContext }) => {
          seenModelIds.push((requestContext.get('controller') as AgentControllerRequestContext<{}>).session.modelId);
          return {
            specificationVersion: 'v2',
            provider: 'test',
            modelId: 'test-model',
            supportedUrls: {},
            doGenerate: async () => {
              throw new Error('not used');
            },
            doStream: async () => ({
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue({ type: 'stream-start', warnings: [] });
                  controller.enqueue({ type: 'text-start', id: 'text' });
                  controller.enqueue({ type: 'text-delta', id: 'text', delta: 'Fixed it.' });
                  controller.enqueue({ type: 'text-end', id: 'text' });
                  controller.enqueue({
                    type: 'finish',
                    finishReason: 'stop',
                    usage: { inputTokens: 1, outputTokens: 2 },
                  });
                  controller.close();
                },
              }),
            }),
          } as any;
        },
      });
      const controller = new AgentController({
        id: 'code-controller',
        memory: new MockMemory({ storage }),
        modes: [{ id: 'build', name: 'Build', default: true, defaultModelId: 'openai/gpt-6.2-sol', agent }],
      });
      return new Mastra({
        logger: false,
        storage,
        agentControllers: { code: controller },
        server: {
          auth: { authenticateToken: async () => null, authorize: async () => true } as any,
          rbac: { getPermissions: async () => [], getRoles: async () => [] } as any,
        },
      });
    }

    function callerContext(permissions: string[]) {
      const requestContext = new RequestContext();
      requestContext.set(MASTRA_USER_KEY, { id: 'user-1' });
      requestContext.set('user', { id: 'user-1' });
      requestContext.set(MASTRA_USER_PERMISSIONS_KEY, permissions);
      return requestContext;
    }

    it('runs an item only for callers who may run the controller, on the requested model', async () => {
      const seenModelIds: string[] = [];
      mastra = securedMastraWithController(seenModelIds);
      const dataset = await mastra.datasets.create({ name: 'code tasks' });
      const item = await dataset.addItem({ input: 'Fix the failing test' });
      const { experimentId } = await dataset.createExperiment({ targetType: 'agent-controller', targetId: 'code' });
      const runItem = (permissions: string[]) =>
        invokeRoute(RUN_EXPERIMENT_ITEM_ROUTE, {
          mastra,
          requestContext: callerContext(permissions),
          pathParams: { datasetId: dataset.id, experimentId, itemId: item.id },
          body: { agentModel: { provider: 'anthropic', modelId: 'claude-sonnet-5-5' } },
        });

      const denied = await runItem(['datasets:*']);
      expect(denied.status).toBe(403);
      expect(seenModelIds).toEqual([]);

      const allowed = await runItem(['datasets:*', 'agent-controller:execute']);
      expect(allowed.status).toBe(200);
      const { result } = allowed.body as { result: { targetType: string; output: unknown; error: unknown } };
      expect(result).toMatchObject({ targetType: 'agent-controller', output: { text: 'Fixed it.' }, error: null });
      expect([...new Set(seenModelIds)]).toEqual(['anthropic/claude-sonnet-5-5']);
      expect(experimentResultResponseSchema.safeParse(result).success).toBe(true);
    });

    it('applies Studio FGA on the controller, as the agent controller routes do', async () => {
      const seenModelIds: string[] = [];
      mastra = securedMastraWithController(seenModelIds);
      let canRunController = false;
      (mastra as any).getStudio = () => ({
        fga: {
          // Grants name the controller by its id ('code-controller'), not its registration key ('code').
          check: async (_user: unknown, { resource }: { resource: { type: string; id: string } }) =>
            resource.type !== 'agent-controller' || (canRunController && resource.id === 'code-controller'),
        },
      });
      const dataset = await mastra.datasets.create({ name: 'code tasks' });
      const item = await dataset.addItem({ input: 'Fix the failing test' });
      const { experimentId } = await dataset.createExperiment({ targetType: 'agent-controller', targetId: 'code' });
      const studioCaller = () => {
        const requestContext = callerContext(['datasets:*', 'agent-controller:execute']);
        requestContext.set(MASTRA_AUTH_MODE_KEY, 'studio');
        return requestContext;
      };
      const runItem = () =>
        invokeRoute(RUN_EXPERIMENT_ITEM_ROUTE, {
          mastra,
          requestContext: studioCaller(),
          pathParams: { datasetId: dataset.id, experimentId, itemId: item.id },
          body: {},
        });
      const startExperiment = () =>
        invokeRoute(TRIGGER_EXPERIMENT_ROUTE, {
          mastra,
          requestContext: studioCaller(),
          pathParams: { datasetId: dataset.id },
          body: { targetType: 'agent-controller', targetId: 'code' },
        });

      expect((await runItem()).status).toBe(403);
      expect((await startExperiment()).status).toBe(403);
      expect(seenModelIds).toEqual([]);

      canRunController = true;
      expect((await runItem()).status).toBe(200);
      expect(seenModelIds).not.toEqual([]);
      expect((await startExperiment()).status).toBe(200);
    });
  });
});

/** The schema of the first property named `name` anywhere in a JSON schema, following local `$ref`s. */
function findPropertySchema(schema: unknown, name: string, root: unknown, seen = new Set<unknown>()): unknown {
  if (!schema || typeof schema !== 'object' || seen.has(schema)) return undefined;
  seen.add(schema);
  const node = schema as Record<string, any>;
  if (typeof node.$ref === 'string') {
    const target = node.$ref
      .replace(/^#\//, '')
      .split('/')
      .reduce((parent: any, key: string) => parent?.[key], root);
    return findPropertySchema(target, name, root, seen);
  }
  if (node.properties?.[name]) return resolveRef(node.properties[name], root);
  for (const value of Object.values(node)) {
    const found = findPropertySchema(value, name, root, seen);
    if (found) return found;
  }
  return undefined;
}

function resolveRef(schema: any, root: unknown): unknown {
  if (typeof schema?.$ref !== 'string') return schema;
  return schema.$ref
    .replace(/^#\//, '')
    .split('/')
    .reduce((parent: any, key: string) => parent?.[key], root);
}
