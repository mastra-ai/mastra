import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Mastra } from '@mastra/core/mastra';
import { InternalSpans, resolveCurrentSpan } from '@mastra/core/observability';
import { Observability, TestExporter } from '@mastra/observability';
import { ApplicationFailure, CancelledFailure } from '@temporalio/activity';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BuildBundler } from './mastra-deployer';
import { MastraPlugin } from './plugin';

const tempDirs: string[] = [];

function moduleUrl(filePath: string): string {
  return `${pathToFileURL(filePath).href}?t=${Date.now()}-${Math.random()}`;
}

async function writeMastraCoreShim(projectRoot: string): Promise<void> {
  const coreDir = path.join(projectRoot, 'node_modules', '@mastra', 'core');
  await mkdir(coreDir, { recursive: true });
  await writeFile(
    path.join(coreDir, 'package.json'),
    JSON.stringify({
      name: '@mastra/core',
      type: 'module',
      exports: {
        './di': './di.js',
        './mastra': './mastra.js',
        './workflows': './workflows.js',
      },
    }),
  );
  await writeFile(
    path.join(coreDir, 'di.js'),
    `export class RequestContext { constructor(entries = {}) { this.entries = entries; } get(key) { return this.entries[key]; } }`,
  );
  await writeFile(
    path.join(coreDir, 'mastra.js'),
    `export class Mastra { constructor(config) { this.config = config; } }`,
  );
  await writeFile(
    path.join(coreDir, 'workflows.js'),
    `export const createStep = args => args; export const createWorkflow = config => ({ then: () => ({ parallel: () => ({ sleep: () => ({ then: () => ({ commit() {} }) }) }) }) });`,
  );
}

async function writeTemporalWorkflowShim(projectRoot: string): Promise<void> {
  const temporalWorkflowDir = path.join(projectRoot, 'node_modules', '@temporalio', 'workflow');
  await mkdir(temporalWorkflowDir, { recursive: true });
  await writeFile(
    path.join(temporalWorkflowDir, 'package.json'),
    JSON.stringify({ name: '@temporalio/workflow', type: 'module', exports: './index.js' }),
  );
  await writeFile(
    path.join(temporalWorkflowDir, 'index.js'),
    `
      export { ApplicationFailure, TemporalFailure, isCancellation } from ${JSON.stringify(import.meta.resolve('@temporalio/workflow'))};
      const getMock = () => globalThis.__temporalWorkflowMock;
      export class CancellationScope {
        static nonCancellable = fn => fn();
        run = fn => fn();
        cancel = () => getMock().cancel();
      }
      export const condition = (...args) => getMock().condition(...args);
      export const defineQuery = (...args) => getMock().defineQuery(...args);
      export const defineSignal = (...args) => getMock().defineSignal(...args);
      export const executeChild = (...args) => getMock().executeChild(...args);
      export const proxyActivities = (...args) => getMock().proxyActivities(...args);
      export const setHandler = (...args) => getMock().setHandler(...args);
      export const sleep = (...args) => getMock().sleep(...args);
      export const patched = (...args) => getMock().patched(...args);
      export const log = { info: (...args) => getMock().log.info(...args) };
    `,
  );
}

function mockCompiledBundle(compiledEntrySource: string, modules: Record<string, string> = {}) {
  return vi.spyOn(BuildBundler.prototype, 'bundle').mockImplementation(async (_entryFile, outputDirectory) => {
    const outputDir = path.join(outputDirectory, 'output');
    await mkdir(outputDir, { recursive: true });
    await writeFile(path.join(outputDir, 'index.mjs'), compiledEntrySource, 'utf8');
    for (const [fileName, source] of Object.entries({ 'mastra.mjs': 'export const unused = true;', ...modules })) {
      await writeFile(path.join(outputDir, fileName), source, 'utf8');
    }
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  delete (globalThis as typeof globalThis & { __temporalWorkflowMock?: unknown }).__temporalWorkflowMock;
  delete (globalThis as typeof globalThis & { __temporalTestObservability?: unknown }).__temporalTestObservability;
  await Promise.all(tempDirs.map(tempDir => rm(tempDir, { recursive: true, force: true })));
  tempDirs.length = 0;
});

describe('MastraPlugin', () => {
  it('retries prebuild after a failed build', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mastra-temporal-prebuild-'));
    tempDirs.push(tempDir);
    const bundleSpy = vi.spyOn(BuildBundler.prototype, 'bundle').mockRejectedValue(new Error('bundle failed'));
    const plugin = new MastraPlugin(path.join(tempDir, 'index.ts'), tempDir);

    await expect(plugin.configureWorker({ taskQueue: 'mastra' } as any)).rejects.toThrow('bundle failed');
    await expect(plugin.configureWorker({ taskQueue: 'mastra' } as any)).rejects.toThrow('bundle failed');

    expect(bundleSpy).toHaveBeenCalledTimes(2);
  });
});

describe('Temporal prebuild integration', () => {
  it('executes generated workflows with generated activities through proxyActivities', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mastra-temporal-prebuild-'));
    tempDirs.push(tempDir);

    const fixtureDir = path.join(import.meta.dirname, '__tests__', 'integration', 'fixtures');
    const projectSrcDir = path.join(tempDir, 'src');
    await cp(fixtureDir, projectSrcDir, { recursive: true });
    await writeMastraCoreShim(tempDir);
    await writeTemporalWorkflowShim(tempDir);

    const entryFile = path.join(projectSrcDir, 'index.ts');
    const compiledEntrySource = `
      import { init } from '@mastra/temporal';

      class Mastra {
        constructor(config) {
          this.config = config;
        }
      }

      const { createWorkflow, createStep } = init({
        client: undefined,
        taskQueue: 'mastra',
        startToCloseTimeout: '5 minutes',
        retry: { maximumAttempts: 5, initialInterval: '5 seconds' },
      });

      const step1 = createStep({
        id: 'step1',
        execute: async ({ inputData }) => ({ value: inputData.input + '-step1' }),
      });

      const innerStep = createStep({
        id: 'inner-step',
        execute: async ({ inputData }) => ({ value: inputData.value + '-inner' }),
      });

      const innerWorkflow = createWorkflow({ id: 'inner-workflow' }).then(innerStep);

      const step2 = createStep({
        id: 'step2',
        execute: async ({ inputData }) => ({ step2: inputData.value + '-step2' }),
      });

      const step3 = createStep({
        id: 'step3',
        execute: async ({ inputData }) => ({ step3: inputData.value + '-step3' }),
      });

      const step4 = createStep({
        id: 'step4',
        execute: async ({ inputData }) => ({ result: inputData.step2.step2 + '|' + inputData.step3.step3 + '|final' }),
      });

      export const complexWorkflow = createWorkflow({ id: 'complex-workflow' })
        .then(step1)
        .then(innerWorkflow)
        .parallel([step2, step3])
        .sleep(1000)
        .then(step4)
        .commit();

      const double = value => value * 2;
      export const mappedWorkflow = createWorkflow({ id: 'mapped-workflow' })
        .map(({ inputData }) => ({ doubled: double(inputData.value) }))
        .commit();

      export const mastra = new Mastra({ workflows: { complexWorkflow, mappedWorkflow } });
    `;
    const bundleSpy = mockCompiledBundle(compiledEntrySource);
    const customActivity = vi.fn(async () => undefined);
    const conflictingActivity = vi.fn(async () => undefined);

    const plugin = new MastraPlugin(entryFile, tempDir);
    const [workerOptions] = await Promise.all([
      plugin.configureWorker({
        taskQueue: 'mastra',
        activities: { customActivity, step1: conflictingActivity },
      } as any),
      plugin.configureWorker({ taskQueue: 'mastra' } as any),
    ]);

    const temporalOutputDir = path.join(tempDir, 'node_modules', '.mastra');
    const workflowPath = path.join(temporalOutputDir, 'workflow.mjs');
    const activitiesPath = path.join(temporalOutputDir, 'activities.mjs');
    const activityBindingsPath = path.join(temporalOutputDir, 'activity-bindings.json');

    expect(workerOptions.workflowsPath).toBe(workflowPath);
    expect(workerOptions.activities).toMatchObject({ customActivity });
    expect(Object.values(workerOptions.activities ?? {})).not.toContain(conflictingActivity);
    expect(bundleSpy).toHaveBeenCalledTimes(1);
    expect(bundleSpy).toHaveBeenCalledWith(entryFile, temporalOutputDir, {
      toolsPaths: [],
      projectRoot: tempDir,
    });

    const [workflowSource, activitiesSource, activityBindingsSource] = await Promise.all([
      readFile(workflowPath, 'utf8'),
      readFile(activitiesPath, 'utf8'),
      readFile(activityBindingsPath, 'utf8'),
    ]);
    const activityBindings = JSON.parse(activityBindingsSource) as { exportName: string; stepId: string }[];

    const normalizedWorkflowSource = workflowSource.replace(/\s+/g, ' ');
    expect(workflowSource).toContain('const complexWorkflow =');
    expect(workflowSource).toContain('const innerWorkflow =');
    expect(workflowSource).toContain('.then("step1")');
    expect(workflowSource).toContain('.thenWorkflow("innerWorkflow", "inner-workflow")');
    expect(normalizedWorkflowSource).toContain(
      '.parallel([{ type: "step", step: { id: "step2" } }, { type: "step", step: { id: "step3" } }])',
    );
    expect(workflowSource).toContain('.sleep(1000)');
    expect(workflowSource).toContain('.then("step4")');
    expect(workflowSource).toContain('.map("mapping_mapped-workflow_0")');
    expect(workflowSource).not.toContain('inputData.value * 2');
    expect(workflowSource).not.toContain('export const mastra');
    expect(workflowSource).not.toContain('createStep({');
    expect(workflowSource).toContain("startToCloseTimeout: '5 minutes'");

    expect(activitiesSource).toContain('function createStep(args)');
    expect(activitiesSource).toContain('const step1 = createStep({');
    expect(activitiesSource).toContain('const innerStep = createStep({');
    expect(activitiesSource).toContain('const step2 = createStep({');
    expect(activitiesSource).toContain('const step3 = createStep({');
    expect(activitiesSource).toContain('const step4 = createStep({');
    expect(activitiesSource).toMatch(/const mappingMappedWorkflow0[\s\S]*export \{[^}]*mappingMappedWorkflow0/);
    expect(activitiesSource).toContain('const double =');
    expect(activitiesSource).not.toContain('const innerWorkflow =');
    expect(activitiesSource).not.toContain('const complexWorkflow =');
    expect(activitiesSource).not.toContain('const mappedWorkflow =');
    expect(activityBindings).toEqual([
      { exportName: 'step1', stepId: 'step1' },
      { exportName: 'innerStep', stepId: 'inner-step' },
      { exportName: 'step2', stepId: 'step2' },
      { exportName: 'step3', stepId: 'step3' },
      { exportName: 'step4', stepId: 'step4' },
      { exportName: 'mappingMappedWorkflow0', stepId: 'mapping_mapped-workflow_0' },
    ]);

    // The Worker's activities, as Temporal runs them: the plugin wrapper around each generated export.
    const activitiesByStepId = workerOptions.activities;
    const sleep = vi.fn(async () => {});
    const executeChild = vi.fn(async (workflowType: string, options: { args: [{ inputData: unknown }] }) => {
      const childWorkflow = workflowModule[workflowType];
      if (typeof childWorkflow !== 'function') {
        throw new Error(`Missing child workflow ${workflowType}`);
      }
      return childWorkflow(...options.args);
    });
    const proxyActivities = vi.fn(() => activitiesByStepId);
    const logInfo = vi.fn();
    let workflowModule: Record<string, unknown>;
    (globalThis as typeof globalThis & { __temporalWorkflowMock: unknown }).__temporalWorkflowMock = {
      condition: vi.fn(async () => true),
      defineQuery: vi.fn((name: string) => name),
      defineSignal: vi.fn((name: string) => name),
      executeChild,
      patched: vi.fn(() => true),
      proxyActivities,
      setHandler: vi.fn(),
      sleep,
      log: {
        info: logInfo,
      },
    };

    workflowModule = (await import(moduleUrl(workflowPath))) as Record<string, unknown>;
    const complexWorkflow = workflowModule.complexWorkflow;
    expect(complexWorkflow).toBeTypeOf('function');

    const result = await (complexWorkflow as (args: { inputData: { input: string } }) => Promise<unknown>)({
      inputData: { input: 'test' },
    });

    expect(result).toEqual({
      status: 'success',
      input: { input: 'test' },
      result: { result: 'test-step1-inner-step2|test-step1-inner-step3|final' },
      state: undefined,
      steps: {
        step1: expect.objectContaining({ status: 'success', output: { value: 'test-step1' } }),
        'inner-workflow': expect.objectContaining({ status: 'success', output: { value: 'test-step1-inner' } }),
        step2: expect.objectContaining({ status: 'success', output: { step2: 'test-step1-inner-step2' } }),
        step3: expect.objectContaining({ status: 'success', output: { step3: 'test-step1-inner-step3' } }),
        // The `.sleep(1000)` between the parallel and step4 passes the parallel output through.
        sleep_0: expect.objectContaining({
          status: 'success',
          output: { step2: { step2: 'test-step1-inner-step2' }, step3: { step3: 'test-step1-inner-step3' } },
        }),
        step4: expect.objectContaining({
          status: 'success',
          output: { result: 'test-step1-inner-step2|test-step1-inner-step3|final' },
        }),
      },
    });
    const mappedWorkflow = workflowModule.mappedWorkflow;
    expect(mappedWorkflow).toBeTypeOf('function');
    await expect(
      (mappedWorkflow as (args: { inputData: { value: number } }) => Promise<unknown>)({
        inputData: { value: 21 },
      }),
    ).resolves.toEqual({
      status: 'success',
      input: { value: 21 },
      result: { doubled: 42 },
      state: undefined,
      steps: {
        'mapping_mapped-workflow_0': expect.objectContaining({ status: 'success', output: { doubled: 42 } }),
      },
    });

    expect(proxyActivities.mock.calls).toEqual(
      Array.from({ length: 3 }, () => [
        { startToCloseTimeout: '5 minutes', retry: { maximumAttempts: 5, initialInterval: '5 seconds' } },
      ]),
    );
    expect(executeChild).toHaveBeenCalledWith('innerWorkflow', {
      args: [{ inputData: { value: 'test-step1' }, validateInputs: true, workflowId: 'complex-workflow' }],
    });
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  describe('step input validation (#28308)', () => {
    type RunWorkflow = (args: { inputData: unknown; requestContext?: Record<string, unknown> }) => Promise<{
      result: unknown;
    }>;

    // Runs the generated Workflow code against the activities the plugin gives the Worker.
    async function buildWorker() {
      const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mastra-temporal-validation-'));
      tempDirs.push(tempDir);
      await writeMastraCoreShim(tempDir);
      await writeTemporalWorkflowShim(tempDir);
      await symlink(
        path.join(import.meta.dirname, '..', 'node_modules', 'zod'),
        path.join(tempDir, 'node_modules', 'zod'),
        'junction',
      );

      mockCompiledBundle(`
        import { init } from '@mastra/temporal';
        import { z } from 'zod';

        const { createWorkflow, createStep } = init({ client: undefined, taskQueue: 'mastra' });

        const read = createStep({
          id: 'read',
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ inputData }) => ({ value: inputData.text }),
        });
        const increment = createStep({
          id: 'increment',
          inputSchema: z.object({ value: z.number(), note: z.string().trim() }),
          execute: async ({ inputData }) => ({ value: inputData.value + 1, note: inputData.note }),
        });
        const tenant = createStep({
          id: 'tenant',
          requestContextSchema: z.object({ tenantId: z.string() }),
          execute: async ({ requestContext }) => ({ tenantId: requestContext.get('tenantId') }),
        });

        export const incrementWorkflow = createWorkflow({ id: 'increment-workflow' }).then(increment).commit();
        export const readWorkflow = createWorkflow({ id: 'read-workflow' }).then(read).then(increment).commit();
        export const uncheckedWorkflow = createWorkflow({ id: 'unchecked-workflow', options: { validateInputs: false } })
          .then(read)
          .then(incrementWorkflow)
          .commit();
        export const tenantWorkflow = createWorkflow({ id: 'tenant-workflow' }).then(tenant).commit();
      `);

      const plugin = new MastraPlugin(path.join(tempDir, 'src', 'index.ts'), tempDir);
      const workerOptions = await plugin.configureWorker({ taskQueue: 'mastra' } as any);
      const activities = workerOptions.activities as Record<string, (params: unknown) => Promise<unknown>>;

      let workflows: Record<string, RunWorkflow> = {};
      (globalThis as typeof globalThis & { __temporalWorkflowMock: unknown }).__temporalWorkflowMock = {
        condition: async () => true,
        defineQuery: (name: string) => name,
        defineSignal: (name: string) => name,
        proxyActivities: () => activities,
        patched: () => true,
        executeChild: (workflowType: string, { args }: { args: [never] }) => workflows[workflowType]!(...args),
        setHandler: () => {},
        sleep: async () => {},
        log: { info: () => {} },
      };
      workflows = await import(moduleUrl(path.join(tempDir, 'node_modules', '.mastra', 'workflow.mjs')));

      return { workflows, activities };
    }

    it('fails the run when a step gets input that breaks its schemas', async () => {
      const { workflows } = await buildWorker();

      // `read` returns a string where `increment` declares a number. Unchecked, the run
      // succeeded with { value: '51' }.
      // The run fails with the Activity's failure as its cause.
      await expect(workflows.readWorkflow!({ inputData: { text: '5' } })).rejects.toMatchObject({
        cause: { type: 'WORKFLOW_STEP_INPUT_VALIDATION_FAILED', nonRetryable: true },
      });
      await expect(workflows.incrementWorkflow!({ inputData: { value: 5, note: ' hi ' } })).resolves.toMatchObject({
        result: { value: 6, note: 'hi' },
      });

      await expect(workflows.tenantWorkflow!({ inputData: {}, requestContext: {} })).rejects.toMatchObject({
        cause: { type: 'WORKFLOW_STEP_REQUEST_CONTEXT_VALIDATION_FAILED', nonRetryable: true },
      });
      await expect(
        workflows.tenantWorkflow!({ inputData: {}, requestContext: { tenantId: 'tenant-1' } }),
      ).resolves.toMatchObject({ result: { tenantId: 'tenant-1' } });
    });

    it('skips the checks for validateInputs: false, its child workflows, and activities scheduled before the upgrade', async () => {
      const { workflows, activities } = await buildWorker();

      await expect(workflows.uncheckedWorkflow!({ inputData: { text: '5' } })).resolves.toMatchObject({
        result: { value: '51' },
      });
      // Activities scheduled before the Worker upgrade carry no flag and run unchecked.
      await expect(activities.increment!({ inputData: { value: '5' } })).resolves.toMatchObject({ value: '51' });
    });
  });

  describe('tracing', () => {
    type RunWorkflow = (
      args: Record<string, unknown>,
    ) => Promise<{ status: string; result?: unknown; traceId?: string; spanId?: string }>;

    // Runs the generated Workflow code against the plugin's Activities. The Worker's Mastra
    // instance has real observability, so the spans are the ones a Worker exports.
    async function buildWorker({ reExportMastra = false } = {}) {
      const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mastra-temporal-tracing-'));
      tempDirs.push(tempDir);
      await writeMastraCoreShim(tempDir);
      await writeTemporalWorkflowShim(tempDir);

      const exporter = new TestExporter();
      const observability = new Observability({
        configs: { default: { serviceName: 'test', exporters: [exporter] } },
      });
      (globalThis as typeof globalThis & { __temporalTestObservability: unknown }).__temporalTestObservability =
        observability;

      const mastraSource =
        'const mastra = (globalThis.__temporalTestMastra = { observability: globalThis.__temporalTestObservability, getAgent() {}, getAgentById() {}, getWorkflow() {}, getWorkflowById() {} });';
      mockCompiledBundle(
        `
        import { init } from '@mastra/temporal';
        import { externalStep } from './external-step.mjs';
        export { externalStep };

        const { createWorkflow, createStep } = init({ client: undefined, taskQueue: 'mastra' });
        ${reExportMastra ? "export { mastra } from './mastra.mjs';" : mastraSource}

        const pack = createStep({
          id: 'pack',
          execute: async ({ inputData, tracingContext }) => {
            tracingContext?.currentSpan?.createChildSpan({ type: 'generic', name: 'inside pack' }).end();
            return inputData;
          },
        });
        const approve = createStep({
          id: 'approve',
          execute: async ({ inputData, resumeData, suspend }) => (resumeData ? inputData : suspend({ question: 'ok?' })),
        });
        const fail = createStep({
          id: 'fail',
          execute: async () => {
            throw new Error('boom');
          },
        });
        const approveB = createStep({
          id: 'approve-b',
          execute: async ({ inputData, resumeData, suspend }) => (resumeData ? inputData : suspend({ question: 'ok?' })),
        });
        const cancelled = createStep({
          id: 'cancelled',
          execute: async () => {
            throw globalThis.__temporalTestCancellation;
          },
        });

        export const packingWorkflow = createWorkflow({ id: 'packing-workflow' }).then(pack).commit();
        export const tripWorkflow = createWorkflow({ id: 'trip-workflow' }).then(packingWorkflow).then(approve).commit();
        export const failingWorkflow = createWorkflow({ id: 'failing-workflow' }).then(fail).commit();
        export const pairWorkflow = createWorkflow({ id: 'pair-workflow' }).parallel([approve, approveB]).commit();
        export const cancelledWorkflow = createWorkflow({ id: 'cancelled-workflow' }).then(cancelled).commit();
        const localMastraStep = createStep({
          id: 'local-mastra-step',
          execute: async ({ mastra: stepMastra }) => ({
            hasMastra: stepMastra !== undefined,
            isWrapped: stepMastra !== undefined && stepMastra !== globalThis.__temporalTestMastra,
          }),
        });

        export const suspendAndFailWorkflow = createWorkflow({ id: 'suspend-and-fail' }).parallel([approve, fail]).commit();
        export const twoApprovalsWorkflow = createWorkflow({ id: 'two-approvals' }).then(approve).then(approveB).commit();
        export const externalStepWorkflow = createWorkflow({ id: 'external-step-workflow' }).then(externalStep).commit();
        export const localMastraWorkflow = createWorkflow({ id: 'local-mastra-workflow' }).then(localMastraStep).commit();
        const currentSpanStep = createStep({
          id: 'current-span-step',
          execute: async ({ tracingContext }) => ({
            inStepSpan: globalThis.__temporalTestCurrentSpan() === tracingContext.currentSpan,
          }),
        });
        export const currentSpanWorkflow = createWorkflow({ id: 'current-span-workflow' }).then(currentSpanStep).commit();
        const small = createStep({ id: 'small', execute: async () => ({}) });
        const count = createStep({ id: 'count', execute: async ({ inputData }) => ({ count: (inputData.count ?? 0) + 1 }) });
        const done = createStep({ id: 'done', execute: async ({ inputData }) => inputData });
        const counted = async ({ inputData }) => inputData.count === 2;
        const broken = async () => false;
        const late = async () => true;
        export const brokenBranchWorkflow = createWorkflow({ id: 'broken-branch-workflow' })
          .branch([[broken, done], [late, small]])
          .commit();
        const item = createStep({ id: 'item', execute: async ({ inputData }) => inputData });
        export const eachWorkflow = createWorkflow({ id: 'each-workflow' }).foreach(item, { concurrency: 2 }).commit();
        export const controlFlowWorkflow = createWorkflow({ id: 'control-flow-workflow' })
          .parallel([pack, small])
          .sleep(10)
          .dountil(count, counted)
          .branch([[counted, done]])
          .commit();
        export const tracingContext = async ({ inputData }) => inputData,
          namedMapWorkflow = createWorkflow({ id: 'named-map-workflow' }).map(tracingContext).commit();
        export const mapWorkflow = createWorkflow({ id: 'map-workflow' })
          .map(async ({ inputData, tracingContext }) => {
            tracingContext.currentSpan.createChildSpan({ type: 'generic', name: 'inside map' }).end();
            return inputData;
          })
          .commit();
      `,
        {
          'mastra.mjs': "export { mastra } from './app.mjs';",
          'app.mjs': `export ${mastraSource}`,
          'external-step.mjs': `
            import { createStep } from '@mastra/core/workflows';
            export const externalStep = createStep({
              id: 'externalStep',
              execute: async ({ mastra: stepMastra, tracingContext }) => ({
                hasMastra: stepMastra !== undefined,
                hasTracingContext: tracingContext?.currentSpan !== undefined,
              }),
            });
          `,
        },
      );

      const plugin = new MastraPlugin(path.join(tempDir, 'src', 'index.ts'), tempDir);
      const workerOptions = await plugin.configureWorker({ taskQueue: 'mastra' } as any);
      const activities = workerOptions.activities as Record<string, (params: unknown) => Promise<unknown>>;

      let workflows: Record<string, RunWorkflow> = {};
      // What a test does when the run cancels a scope.
      const scope = { cancel: () => {} };
      // Each run registers its handlers, so the first of each name is the top-level run's.
      const handlers: Record<string, ((payload?: unknown) => unknown)[]> = {};
      (globalThis as typeof globalThis & { __temporalWorkflowMock: unknown }).__temporalWorkflowMock = {
        condition: async (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true)),
        defineQuery: (name: string) => name,
        defineSignal: (name: string) => name,
        // Temporal sends payloads as JSON, so a span crosses each Activity as plain data.
        proxyActivities: () =>
          new Proxy(activities, {
            get: (target, name: string) => async (params: unknown) => {
              const result = await target[name]!(structuredClone(params));
              return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
            },
          }),
        patched: () => true,
        executeChild: (workflowType: string, { args }: { args: [never] }) => workflows[workflowType]!(...args),
        setHandler: (name: string, handler: (payload?: unknown) => unknown) => (handlers[name] ??= []).push(handler),
        sleep: async () => {},
        cancel: () => scope.cancel(),
        log: { info: () => {} },
      };
      workflows = await import(moduleUrl(path.join(tempDir, 'node_modules', '.mastra', 'workflow.mjs')));

      return { workflows, activities, exporter, observability, handlers, scope };
    }

    it('records a run, its steps, a nested workflow and a resume as one trace', async () => {
      const { workflows, exporter, handlers } = await buildWorker();
      const traceId = 'a'.repeat(32);

      const run = workflows.tripWorkflow!({
        inputData: { city: 'Delhi' },
        runId: 'run-1',
        tracing: {},
        tracingOptions: { traceId },
      });
      await vi.waitFor(() => expect(handlers['mastra.status']![0]!()).toMatchObject({ status: 'suspended', traceId }));
      handlers['mastra.resume']![0]!({ step: 'approve', resumeData: { ok: true } });

      await expect(run).resolves.toMatchObject({ status: 'success', traceId });
      expect((await run).spanId).toBe(exporter.getAllSpans().find(span => span.name.endsWith('(resumed)'))!.id);
      expect(exporter.getTraceIds()).toEqual([traceId]);
      expect(exporter.getIncompleteSpans()).toEqual([]);
      expect(exporter.generateStructureGraph()).toEqual([
        `workflow_run: "workflow run: 'trip-workflow'"`,
        `├── workflow_step: "workflow step: 'packing-workflow'"`,
        `│   └── workflow_run: "workflow run: 'packing-workflow'"`,
        `│       └── workflow_step: "workflow step: 'pack'"`,
        `│           └── generic: "inside pack"`,
        `├── workflow_step: "workflow step: 'approve'"`,
        `└── workflow_run: "workflow run: 'trip-workflow' (resumed)"`,
        `    └── workflow_step: "workflow step: 'approve'"`,
      ]);
      // Exporters such as Langfuse name the trace after its root spans. A resumed run span is one in core too.
      expect(
        exporter
          .getAllSpans()
          .filter(span => span.isRootSpan)
          .map(span => span.name),
      ).toEqual(["workflow run: 'trip-workflow'", "workflow run: 'trip-workflow' (resumed)"]);
      expect(exporter.getAllSpans().filter(span => span.name.includes('approve'))).toMatchObject([
        { output: { question: 'ok?' }, attributes: { status: 'suspended' } },
        { output: { city: 'Delhi' }, attributes: { status: 'success' } },
      ]);
    });

    it('gives a nested workflow its own tracing policy, not the policy of the run', async () => {
      const { workflows, exporter, handlers } = await buildWorker();
      const hidden = { internal: InternalSpans.WORKFLOW };

      const run = workflows.tripWorkflow!({
        inputData: {},
        runId: 'run-1',
        tracing: { tracingPolicy: hidden, tracingPolicies: { 'trip-workflow': hidden } },
      });
      await vi.waitFor(() => expect(handlers['mastra.status']![0]!()).toMatchObject({ status: 'suspended' }));
      handlers['mastra.resume']![0]!({ step: 'approve', resumeData: { ok: true } });

      await expect(run).resolves.toMatchObject({ status: 'success' });
      expect(exporter.generateStructureGraph()).toEqual([
        `workflow_run: "workflow run: 'packing-workflow'"`,
        `└── workflow_step: "workflow step: 'pack'"`,
        `    └── generic: "inside pack"`,
      ]);
    });

    it('gives the tracing options of a resume to the resumed run span', async () => {
      const { workflows, exporter, handlers } = await buildWorker();

      const run = workflows.tripWorkflow!({ inputData: { city: 'Delhi' }, tracing: {} });
      await vi.waitFor(() => expect(handlers['mastra.status']![0]!()).toMatchObject({ status: 'suspended' }));
      handlers['mastra.resume']![0]!({
        step: 'approve',
        resumeData: { ok: true },
        tracingOptions: { metadata: { approvedBy: 'ops' } },
      });

      await expect(run).resolves.toMatchObject({ status: 'success' });
      expect(exporter.getAllSpans().find(span => span.name.endsWith('(resumed)'))).toMatchObject({
        metadata: { approvedBy: 'ops' },
      });
    });

    it('records a run when the entry re-exports its Mastra instance through other modules', async () => {
      const { workflows, exporter } = await buildWorker({ reExportMastra: true });

      await expect(workflows.packingWorkflow!({ inputData: {}, runId: 'run-1', tracing: {} })).resolves.toMatchObject({
        status: 'success',
      });
      expect(exporter.generateStructureGraph()).toEqual([
        `workflow_run: "workflow run: 'packing-workflow'"`,
        `└── workflow_step: "workflow step: 'pack'"`,
        `    └── generic: "inside pack"`,
      ]);
    });

    it('records a parallel, a sleep, a loop and a branch as spans with their steps under them', async () => {
      const { workflows, activities, exporter } = await buildWorker();
      // An app registers its condition functions as Activities itself.
      activities.counted = async params => (params as { inputData: { count: number } }).inputData.count === 2;

      await expect(workflows.controlFlowWorkflow!({ inputData: {}, tracing: {} })).resolves.toMatchObject({
        status: 'success',
      });
      expect(exporter.getIncompleteSpans()).toEqual([]);
      expect(exporter.generateStructureGraph()).toEqual([
        `workflow_run: "workflow run: 'control-flow-workflow'"`,
        `├── workflow_parallel: "parallel: '2 branches'"`,
        `│   ├── workflow_step: "workflow step: 'pack'"`,
        `│   │   └── generic: "inside pack"`,
        `│   └── workflow_step: "workflow step: 'small'"`,
        `├── workflow_sleep: "sleep: 10ms"`,
        `├── workflow_loop: "loop: 'dountil'"`,
        `│   ├── workflow_step: "workflow step: 'count'"`,
        `│   ├── workflow_conditional_eval: "condition: 'dountil'"`,
        `│   ├── workflow_step: "workflow step: 'count'"`,
        `│   └── workflow_conditional_eval: "condition: 'dountil'"`,
        `└── workflow_conditional: "conditional: '1 conditions'"`,
        `    ├── workflow_conditional_eval: "condition '0'"`,
        `    └── workflow_step: "workflow step: 'done'"`,
      ]);
    });

    it('gives a map callback its span as tracing context', async () => {
      const { workflows, exporter } = await buildWorker();

      await expect(workflows.mapWorkflow!({ inputData: {}, tracing: {} })).resolves.toMatchObject({
        status: 'success',
      });
      expect(exporter.generateStructureGraph()).toEqual([
        `workflow_run: "workflow run: 'map-workflow'"`,
        `└── workflow_step: "workflow step: 'mapping_map-workflow_0'"`,
        `    └── generic: "inside map"`,
      ]);
    });

    it('runs a map callback that has the name of a value the callback receives', async () => {
      const { workflows } = await buildWorker();

      await expect(workflows.namedMapWorkflow!({ inputData: { city: 'Delhi' } })).resolves.toMatchObject({
        status: 'success',
        result: { city: 'Delhi' },
      });
    });

    it('runs a step inside its span', async () => {
      const { workflows } = await buildWorker();
      // A Mastra instance turns on the storage that core reads the current span from.
      new Mastra({ logger: false });
      (globalThis as typeof globalThis & { __temporalTestCurrentSpan: unknown }).__temporalTestCurrentSpan =
        resolveCurrentSpan;

      await expect(workflows.currentSpanWorkflow!({ inputData: {}, tracing: {} })).resolves.toMatchObject({
        result: { inStepSpan: true },
      });
    });

    it('ends the step and run spans with the error of a failed step', async () => {
      const { workflows, exporter } = await buildWorker();

      const failure = await workflows.failingWorkflow!({ inputData: {}, tracing: {} }).catch(error => error);

      const [runSpan, stepSpan] = exporter.getAllSpans();
      expect(failure.details[0].traceId).toBe(runSpan!.traceId);
      expect(runSpan).toMatchObject({ errorInfo: { message: 'boom' }, attributes: { status: 'failed' } });
      expect(stepSpan).toMatchObject({ errorInfo: { message: 'boom' }, attributes: { status: 'failed' } });
      expect(exporter.getIncompleteSpans()).toEqual([]);
    });

    it('ends the span of a cancelled or shut-down step as canceled and of a timed-out one as failed', async () => {
      const { workflows, exporter } = await buildWorker();
      const testGlobal = globalThis as typeof globalThis & { __temporalTestCancellation: unknown };

      for (const reason of ['CANCELLED', 'WORKER_SHUTDOWN', 'TIMED_OUT']) {
        const cancellation = new CancelledFailure(reason);
        testGlobal.__temporalTestCancellation = cancellation;
        await expect(workflows.cancelledWorkflow!({ inputData: {}, tracing: {} })).rejects.toBe(cancellation);
      }

      expect(
        exporter
          .getAllSpans()
          .filter(span => span.name === "workflow step: 'cancelled'")
          .map(span => span.attributes?.status),
      ).toEqual(['canceled', 'canceled', 'failed']);
    });

    it('reports a suspension and takes its resume while the run span is still exporting', async () => {
      const { workflows, activities, handlers } = await buildWorker();
      const endSpan = activities['mastra.span.end']!;
      let finishExport!: () => void;
      const exporting = new Promise<void>(resolve => (finishExport = resolve));
      activities['mastra.span.end'] = async params => {
        if ((params as { status: string }).status === 'suspended') {
          await exporting;
        }
        return endSpan(params);
      };

      const run = workflows.tripWorkflow!({ inputData: { city: 'Delhi' }, tracing: {} });
      await vi.waitFor(() => expect(handlers['mastra.status']![0]!()).toMatchObject({ status: 'suspended' }));
      handlers['mastra.resume']![0]!({ step: 'approve', resumeData: { ok: true } });
      finishExport();

      await expect(run).resolves.toMatchObject({ status: 'success' });
    });

    it('fails the run when a condition fails and ends the span of every condition', async () => {
      const { workflows, activities, exporter, scope } = await buildWorker();
      activities.broken = async () => {
        throw ApplicationFailure.nonRetryable('boom');
      };
      // This condition never returns. Temporal fails its call when the run cancels it.
      activities.late = () =>
        new Promise((_, reject) => {
          scope.cancel = () => reject(new CancelledFailure('cancelled'));
        });
      const endSpan = activities['mastra.span.end']!;
      activities['mastra.span.end'] = async params => {
        if ((params as { status: string }).status === 'canceled') {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        return endSpan(params);
      };

      await expect(workflows.brokenBranchWorkflow!({ inputData: {}, tracing: {} })).rejects.toThrow('boom');
      expect(exporter.getIncompleteSpans()).toEqual([]);
    });

    it('keeps an item that starts after a failed item under the foreach span', async () => {
      const { workflows, activities, exporter } = await buildWorker();
      const item = activities.item!;
      activities.item = async params => {
        if ((params as { inputData: number }).inputData === 1) {
          throw ApplicationFailure.nonRetryable('boom');
        }
        // The second item ends after the foreach span. Then its worker starts the third item.
        await new Promise(resolve => setTimeout(resolve, 20));
        return item(params);
      };

      await expect(workflows.eachWorkflow!({ inputData: [1, 2, 3], tracing: {} })).rejects.toThrow('boom');
      const items = () => exporter.getAllSpans().filter(span => span.name === "workflow step: 'item'");
      await vi.waitFor(() => expect(items()).toHaveLength(2));
      const foreach = exporter.getAllSpans().find(span => span.name === "loop: 'foreach'")!;
      expect(items().map(span => span.parentSpanId)).toEqual([foreach.id, foreach.id]);
    });

    it('records parallel steps that resume together under the resumed run span', async () => {
      const { workflows, activities, handlers, exporter } = await buildWorker();
      const startSpan = activities['mastra.span.start']!;
      // The resumed run span starts slowly, so both steps resume while it starts.
      activities['mastra.span.start'] = async params => {
        if ((params as { resumeFrom?: unknown }).resumeFrom) {
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        return startSpan(params);
      };

      const run = workflows.pairWorkflow!({ inputData: { city: 'Delhi' }, tracing: {} });
      await vi.waitFor(() =>
        expect(handlers['mastra.status']![0]!()).toMatchObject({
          steps: { approve: { status: 'suspended' }, 'approve-b': { status: 'suspended' } },
        }),
      );
      handlers['mastra.resume']![0]!({ step: 'approve', resumeData: { ok: true } });
      handlers['mastra.resume']![0]!({ step: 'approve-b', resumeData: { ok: true } });

      await expect(run).resolves.toMatchObject({ status: 'success' });
      const resumed = exporter.getAllSpans().find(span => span.name.endsWith('(resumed)'))!;
      const parallel = exporter.getAllSpans().find(span => span.parentSpanId === resumed.id)!;
      expect(parallel).toMatchObject({ name: "parallel: '2 branches'", attributes: { status: 'success' } });
      expect(exporter.getIncompleteSpans()).toEqual([]);
      expect(
        exporter
          .getAllSpans()
          .filter(span => span.parentSpanId === parallel.id)
          .map(span => span.name)
          .sort(),
      ).toEqual(["workflow step: 'approve'", "workflow step: 'approve-b'"]);
    });

    it('ends the resumed run span as suspended while a parallel step still waits for its resume', async () => {
      const { workflows, handlers, exporter } = await buildWorker();
      const status = () => handlers['mastra.status']![0]!() as { steps: Record<string, { status?: string }> };

      const run = workflows.pairWorkflow!({ inputData: { city: 'Delhi' }, tracing: {} });
      await vi.waitFor(() => expect(status().steps['approve-b']?.status).toBe('suspended'));
      handlers['mastra.resume']![0]!({ step: 'approve', resumeData: { ok: true } });
      await vi.waitFor(() => expect(status().steps.approve?.status).toBe('success'));
      handlers['mastra.resume']![0]!({ step: 'approve-b', resumeData: { ok: true } });

      await expect(run).resolves.toMatchObject({ status: 'success' });
      expect(
        exporter
          .getAllSpans()
          .filter(span => span.type === 'workflow_run')
          .map(span => [span.name, span.attributes?.status]),
      ).toEqual([
        ["workflow run: 'pair-workflow'", 'suspended'],
        ["workflow run: 'pair-workflow' (resumed)", 'suspended'],
        ["workflow run: 'pair-workflow' (resumed)", 'success'],
      ]);
    });

    it('starts the resumed run span on the next resume when one fails to start', async () => {
      const { workflows, activities, handlers, exporter } = await buildWorker();
      const startSpan = activities['mastra.span.start']!;
      let resumedStarts = 0;
      activities['mastra.span.start'] = async params => {
        if ((params as { resumeFrom?: unknown }).resumeFrom && resumedStarts++ === 0) {
          throw new Error('span start failed');
        }
        return startSpan(params);
      };
      const status = () => handlers['mastra.status']![0]!() as { suspended?: string[][]; spanId?: string };

      const run = workflows.twoApprovalsWorkflow!({ inputData: {}, tracing: {} });
      await vi.waitFor(() => expect(status().suspended).toEqual([['approve']]));
      handlers['mastra.resume']![0]!({ step: 'approve', resumeData: { ok: true } });
      await vi.waitFor(() => expect(status().suspended).toEqual([['approve-b']]));
      // The ended span of the first suspension is no span of this part of the run.
      expect(status().spanId).toBeUndefined();
      handlers['mastra.resume']![0]!({ step: 'approve-b', resumeData: { ok: true } });

      const result = await run;
      const resumed = exporter.getAllSpans().find(span => span.name.endsWith('(resumed)'))!;
      expect(result.spanId).toBe(resumed.id);
      expect(
        exporter
          .getAllSpans()
          .filter(span => span.parentSpanId === resumed.id)
          .map(span => span.name),
      ).toEqual(["workflow step: 'approve-b'"]);
    });

    it('fails the run span when a parallel branch fails while another is suspended', async () => {
      const { workflows, exporter } = await buildWorker();

      await expect(workflows.suspendAndFailWorkflow!({ inputData: {}, tracing: {} })).rejects.toThrow('boom');
      expect(
        exporter
          .getAllSpans()
          .filter(span => span.type === 'workflow_run' || span.type === 'workflow_parallel')
          .map(span => span.attributes?.status),
      ).toEqual(['failed', 'failed']);
    });

    it('runs a step when observability throws in its Activity', async () => {
      const { workflows, activities, observability } = await buildWorker();
      const startSpan = activities['mastra.span.start']!;
      // The run span starts, then the selector throws for the step.
      activities['mastra.span.start'] = async params => {
        const span = await startSpan(params);
        vi.spyOn(observability, 'getSelectedInstance').mockImplementation(() => {
          throw new Error('selector failed');
        });
        return span;
      };

      await expect(workflows.packingWorkflow!({ inputData: { city: 'Delhi' }, tracing: {} })).resolves.toMatchObject({
        status: 'success',
        result: { city: 'Delhi' },
      });
    });

    it('runs and traces a step when observability throws for its tracing context', async () => {
      const { workflows, exporter, observability } = await buildWorker();
      vi.spyOn(observability.getDefaultInstance()!, 'getLoggerContext').mockImplementation(() => {
        throw new Error('logger context failed');
      });

      await expect(workflows.packingWorkflow!({ inputData: { city: 'Delhi' }, tracing: {} })).resolves.toMatchObject({
        status: 'success',
        result: { city: 'Delhi' },
      });
      expect(exporter.getIncompleteSpans()).toEqual([]);
    });

    it('finishes the run when a span Activity fails', async () => {
      const { workflows, activities } = await buildWorker();
      activities['mastra.span.start'] = async () => {
        throw new Error('Activity function mastra.span.start is not registered on this Worker');
      };

      await expect(workflows.packingWorkflow!({ inputData: { city: 'Delhi' }, tracing: {} })).resolves.toMatchObject({
        status: 'success',
        result: { city: 'Delhi' },
      });
    });

    it('only passes mastra to steps in modules with a mastra binding, regardless of tracing', async () => {
      const { workflows, activities } = await buildWorker();

      // Module without a mastra binding never receives mastra (tracing on or off)
      await expect(workflows.externalStepWorkflow!({ inputData: {}, tracing: {} })).resolves.toMatchObject({
        status: 'success',
        result: { hasMastra: false, hasTracingContext: true },
      });
      await expect(workflows.externalStepWorkflow!({ inputData: {} })).resolves.toMatchObject({
        status: 'success',
        result: { hasMastra: false, hasTracingContext: false },
      });

      // Module with a mastra binding receives wrapped mastra when tracing is on, unwrapped when off
      await expect(workflows.localMastraWorkflow!({ inputData: {}, tracing: {} })).resolves.toMatchObject({
        status: 'success',
        result: { hasMastra: true, isWrapped: true },
      });
      await expect(workflows.localMastraWorkflow!({ inputData: {} })).resolves.toMatchObject({
        status: 'success',
        result: { hasMastra: true, isWrapped: false },
      });

      // Same behavior when span start fails
      activities['mastra.span.start'] = async () => {
        throw new Error('span start failed');
      };
      await expect(workflows.externalStepWorkflow!({ inputData: {}, tracing: {} })).resolves.toMatchObject({
        status: 'success',
        result: { hasMastra: false, hasTracingContext: false },
      });
      await expect(workflows.localMastraWorkflow!({ inputData: {}, tracing: {} })).resolves.toMatchObject({
        status: 'success',
        result: { hasMastra: true, isWrapped: false },
      });
    });
  });

  it('excludes Node dependencies used inside activities from generated workflows', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mastra-temporal-node-isolation-'));
    tempDirs.push(tempDir);
    const entryFile = path.join(tempDir, 'src', 'index.ts');
    await mkdir(path.dirname(entryFile), { recursive: true });
    await writeFile(entryFile, 'export {};');

    mockCompiledBundle(`
      import { readFileSync } from 'node:fs';
      import { createStep, createWorkflow } from '@mastra/core/workflows';

      const readResource = createStep({
        id: 'read-resource',
        execute: async () => ({
          size: readFileSync(new URL(import.meta.url)).byteLength,
          fs: await import('node:fs'),
        }),
      });
      export const resourceWorkflow = createWorkflow({ id: 'resource-workflow' })
        .then(readResource)
        .commit();
    `);

    const plugin = new MastraPlugin(entryFile, tempDir);
    await plugin.configureWorker({ taskQueue: 'mastra' } as any);

    const outputDir = path.join(tempDir, 'node_modules', '.mastra');
    const workflowSource = await readFile(path.join(outputDir, 'workflow.mjs'), 'utf8');
    const activitiesSource = await readFile(path.join(outputDir, 'activities.mjs'), 'utf8');

    expect(workflowSource).toContain('const resourceWorkflow =');
    expect(workflowSource).toContain('.then("read-resource")');
    expect(workflowSource).not.toContain('node:fs');
    expect(workflowSource).not.toContain('readFileSync');
    expect(activitiesSource).toContain("from 'node:fs'");
    expect(activitiesSource).toContain("import('node:fs')");
    expect(activitiesSource).toContain('readFileSync');
  });

  it('rejects Node dependencies that remain after workflow tree-shaking', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mastra-temporal-node-rejection-'));
    tempDirs.push(tempDir);
    const entryFile = path.join(tempDir, 'src', 'index.ts');
    await mkdir(path.dirname(entryFile), { recursive: true });
    await writeFile(entryFile, 'export {};');

    mockCompiledBundle(`
      import { readFileSync } from 'node:fs';
      import { createStep, createWorkflow } from '@mastra/core/workflows';

      readFileSync(new URL(import.meta.url));
      const readResource = createStep({
        id: 'read-resource',
        execute: async () => readFileSync(new URL(import.meta.url)).byteLength,
      });
      export const resourceWorkflow = createWorkflow({ id: 'resource-workflow' })
        .then(readResource)
        .commit();
    `);

    const plugin = new MastraPlugin(entryFile, tempDir);

    await expect(plugin.configureWorker({ taskQueue: 'mastra' } as any)).rejects.toThrow(
      "Temporal workflow bundle cannot depend on Node.js builtin 'node:fs'",
    );
  });

  it('rejects dynamic Node dependencies that remain after workflow tree-shaking', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mastra-temporal-dynamic-node-rejection-'));
    tempDirs.push(tempDir);
    const entryFile = path.join(tempDir, 'src', 'index.ts');
    await mkdir(path.dirname(entryFile), { recursive: true });
    await writeFile(entryFile, 'export {};');

    mockCompiledBundle(`
      import { createWorkflow } from '@mastra/core/workflows';

      await import('node:fs');
      export const resourceWorkflow = createWorkflow({ id: 'resource-workflow' }).commit();
    `);

    const plugin = new MastraPlugin(entryFile, tempDir);

    await expect(plugin.configureWorker({ taskQueue: 'mastra' } as any)).rejects.toThrow(
      "Temporal workflow bundle cannot depend on Node.js builtin 'node:fs'",
    );
  });
});
