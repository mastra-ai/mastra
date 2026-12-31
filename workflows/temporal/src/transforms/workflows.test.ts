import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildTemporalWorkflowModule } from './workflows';

function stripInlineSourceMap(code: string): string {
  return code.replace(/\n\/\/# sourceMappingURL=data:application\/json[^\n]*\n?$/, '');
}

async function transform(source: string, siblingFiles: Record<string, string> = {}): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'temporal-workflow-transform-'));
  const inputPath = path.join(directory, 'weather-workflow.mjs');
  await writeFile(inputPath, source);
  for (const [fileName, contents] of Object.entries(siblingFiles)) {
    await writeFile(path.join(directory, fileName), contents);
  }

  const { outputPath } = await buildTemporalWorkflowModule(inputPath, directory, 'workflow.mjs');
  return stripInlineSourceMap(await readFile(outputPath, 'utf-8'));
}

describe('workflow transform', () => {
  it.each([
    '...{ retry: { maximumAttempts: 5 } }',
    '...{ ...{ retry: { maximumAttempts: 5 } } }',
    'retry: { maximumAttempts: 0 }, ...{ retry: { maximumAttempts: 5 } }',
    '...{ retry: { maximumAttempts: 0 } }, retry: { maximumAttempts: 5 }',
  ])('preserves retry options and override order from inline spreads: %s', async options => {
    const result = await transform(`
      import { init } from '@mastra/temporal';
      const { createWorkflow } = init({ client: undefined, taskQueue: 'mastra', ${options} });
      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then('fetch-weather').commit();
    `);

    expect(result).toMatch(/createWorkflow\('weather-workflow',\s*\{\s*retry: \{\s*maximumAttempts: 5\s*\}\s*\}\)/);
    expect(result).not.toContain('maximumAttempts: 0');
  });

  it('preserves builds with unresolved init option spreads and no activity options', async () => {
    const result = await transform(`
      import { init } from '@mastra/temporal';
      const config = { taskQueue: 'mastra' };
      const { createWorkflow } = init({ client: undefined, ...config });
      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then('fetch-weather').commit();
    `);

    expect(result).toContain("createWorkflow('weather-workflow')");
  });

  it.each([
    "...config, retry: { maximumAttempts: 5 }, startToCloseTimeout: '5 minutes'",
    "retry: { maximumAttempts: 5 }, startToCloseTimeout: '5 minutes', ...config",
  ])('forwards explicit activity options while skipping unresolved spreads: %s', async options => {
    const result = await transform(`
      import { init } from '@mastra/temporal';
      const config = { retry: { maximumAttempts: 99 }, startToCloseTimeout: '99 minutes' };
      const { createWorkflow } = init({ client: undefined, taskQueue: 'mastra', ${options} });
      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then('fetch-weather').commit();
    `);

    expect(result).toMatch(
      /createWorkflow\('weather-workflow',\s*\{\s*retry: \{\s*maximumAttempts: 5\s*\},\s*startToCloseTimeout: '5 minutes'\s*\}\)/,
    );
    expect(result).not.toContain('maximumAttempts: 99');
    expect(result).not.toContain("'99 minutes'");
  });

  it.each([true, false])('injects activity retries with configured timeout: %s', async withTimeout => {
    const result = await transform(`
      import { init } from '@mastra/temporal';
      const { createWorkflow } = init({
        client: undefined,
        taskQueue: 'mastra',
        ${withTimeout ? "startToCloseTimeout: '5 minutes'," : ''}
        retry: {
          initialInterval: '5 seconds',
          backoffCoefficient: 2,
          maximumInterval: '5 minutes',
          maximumAttempts: 5,
          nonRetryableErrorTypes: ['ValidationError'],
        },
      });
      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then('fetch-weather').commit();
    `);

    expect(result).toMatch(/createWorkflow\('weather-workflow',\s*\{/);
    expect(result).toContain('retry: {');
    expect(result).toContain("initialInterval: '5 seconds'");
    expect(result).toContain('backoffCoefficient: 2');
    expect(result).toContain("maximumInterval: '5 minutes'");
    expect(result).toContain('maximumAttempts: 5');
    expect(result).toContain("nonRetryableErrorTypes: ['ValidationError']");
    if (withTimeout) {
      expect(result).toContain("startToCloseTimeout: '5 minutes'");
    }
  });

  it.each(['weather-workflow'])('matches fixture output for %s', async fixtureName => {
    const inputPath = fileURLToPath(new URL(`./__fixtures__/workflow/${fixtureName}/input.mjs`, import.meta.url));
    const outputPath = fileURLToPath(new URL(`./__fixtures__/workflow/${fixtureName}/output.js`, import.meta.url));
    const expected = await readFile(outputPath, 'utf-8');
    const directory = await mkdtemp(path.join(tmpdir(), 'temporal-workflow-fixture-'));

    const { outputPath: resultPath } = await buildTemporalWorkflowModule(inputPath, directory, 'workflow.mjs');
    const result = stripInlineSourceMap(await readFile(resultPath, 'utf-8'));

    expect(result).toBe(expected);
    expect(result).toContain('export { weatherWorkflow };');
    expect(result).toContain("createWorkflow('weather-workflow')");
  });

  it('exports workflows using the normalized workflow id name', async () => {
    const result = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      export const customName = createWorkflow({ id: 'weather-forecast' }).then('fetch-weather');
    `);

    expect(result).toMatch(/export\s*(const\s+weatherForecastWorkflow\s*=|\{\s*weatherForecastWorkflow\s*\})/);
    expect(result).toContain("createWorkflow('weather-forecast')");
    expect(result).not.toContain('const customName =');
  });

  it('rewrites named workflow exports to reference normalized bindings', async () => {
    const result = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      const customName = createWorkflow({ id: 'weather-forecast' }).then('fetch-weather');
      export { customName as defaultWorkflow };
      export default customName;
    `);

    expect(result).toContain('const weatherForecastWorkflow =');
    expect(result).toContain('weatherForecastWorkflow as default');
    expect(result).toContain('weatherForecastWorkflow as defaultWorkflow');
    expect(result).not.toContain('export { customName as defaultWorkflow };');
    expect(result).not.toContain('export default customName;');
  });

  it('rewrites nested workflow references as child workflow calls', async () => {
    const result = await transform(`
      import { createStep, createWorkflow } from '@mastra/core/workflows';

      const fetchWeather = createStep({ id: 'fetch-weather', execute: async () => ({}) });
      const subWorkflow = createWorkflow({ id: 'fetch-weather' }).then(fetchWeather);
      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then(subWorkflow);
    `);

    expect(result).toContain('const fetchWeatherWorkflow =');
    expect(result).toContain('const weatherWorkflow =');
    expect(result).toContain('.thenWorkflow("fetchWeatherWorkflow", "fetch-weather")');
    expect(result).not.toContain('.then("subWorkflow")');
  });

  it('preserves child workflows passed directly to parallel', async () => {
    const result = await transform(`
      import { createStep, createWorkflow } from '@mastra/core/workflows';

      const childStep = createStep({ id: 'child-step', execute: async () => ({}) });
      const child = createWorkflow({ id: 'child' }).then(childStep).commit();
      export const parent = createWorkflow({ id: 'parent' }).parallel([child]).commit();
    `);

    expect(result).toContain('type: "childWorkflow"');
    expect(result).toContain('workflowType: "childWorkflow"');
    expect(result).toContain('id: "child"');
    expect(result).not.toContain('.parallel(["child"])');
  });

  it.each([
    ['branch', '.branch([[check, child]])'],
    ['dowhile', '.dowhile(child, check)'],
    ['dountil', '.dountil(child, check)'],
    ['foreach', '.foreach(child, { concurrency: 2 })'],
  ])('preserves child workflows passed to %s', async (_method, call) => {
    const result = await transform(`
      import { createStep, createWorkflow } from '@mastra/core/workflows';

      const childStep = createStep({ id: 'child-step', execute: async () => ({}) });
      const child = createWorkflow({ id: 'child' }).then(childStep).commit();
      const check = async () => true;
      export const parent = createWorkflow({ id: 'parent' })${call}.commit();
    `);

    expect(result).toMatch(/type: "childWorkflow",\s*workflowType: "childWorkflow",\s*id: "child"/);
  });

  it('resolves steps returned by factory functions', async () => {
    const result = await transform(`
      import { createStep, createWorkflow } from '@mastra/core/workflows';

      function createPlanActivities() {
        return createStep({ id: 'plan-activities', execute: async () => ({}) });
      }

      const planActivities = createPlanActivities();
      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' })
        .then(planActivities)
        .then(createPlanActivities());
    `);

    expect(result).toContain('.then("plan-activities").then("plan-activities")');
    expect(result).not.toContain('.then("planActivities")');
    expect(result).not.toContain('.then("createPlanActivities")');
  });

  it('rewrites callback mappings as generated activity steps', async () => {
    const result = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';
      import { z } from 'zod';

      export const mappedWorkflow = createWorkflow({
        id: 'mapped-workflow',
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ doubled: z.number() }),
      })
        .map(({ inputData }) => ({ doubled: inputData.value * 2 }))
        .commit();
    `);

    expect(result).toContain('.map("mapping_mapped-workflow_0")');
  });

  it('keeps mapping order and assigns stable ordinal ids', async () => {
    const result = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      const mapValue = ({ inputData }) => ({ value: inputData.value + 1 });
      export const mappedWorkflow = createWorkflow({ id: 'mapped-workflow' })
        .then('before')
        .map(mapValue)
        .then('between')
        .map(async ({ inputData }) => ({ value: inputData.value * 2 }))
        .then('after')
        .commit();
    `);

    expect(result).toContain(
      '.then("before").map("mapping_mapped-workflow_0").then("between").map("mapping_mapped-workflow_1").then("after").commit()',
    );
  });

  it('rejects unsupported mapping forms with actionable errors', async () => {
    await expect(
      transform(`
        import { createWorkflow } from '@mastra/core/workflows';
        export const mappedWorkflow = createWorkflow({ id: 'mapped-workflow' })
          .map({ value: { path: 'inputData.value' } })
          .commit();
      `),
    ).rejects.toThrow('does not yet support declarative object mappings');

    await expect(
      transform(`
        import { createWorkflow } from '@mastra/core/workflows';
        const getMapping = () => ({ inputData }) => inputData;
        export const mappedWorkflow = createWorkflow({ id: 'mapped-workflow' })
          .map(getMapping())
          .commit();
      `),
    ).rejects.toThrow('requires an inline function or a statically declared function identifier');
  });

  // A setting the build cannot read is left out, so the Worker uses the one run.start() sends.
  const readSetting = 'validateInputs: false';
  const leftOut = "createWorkflow('checked-workflow')";
  it.each([
    ['options: { ...sharedOptions, validateInputs: false }', readSetting],
    ["options: { ['validateInputs']: false }", readSetting],
    ['options: { validateInputs: false, tracingPolicy: sharedOptions.tracingPolicy }', readSetting],
    ['options: sharedOptions', leftOut],
    ['options: { validateInputs: flag }', leftOut],
    ['options: { validateInputs: false, ...sharedOptions }', leftOut],
    ['options: { [key]: false }', leftOut],
  ])('reads validateInputs from %s at build time', async (options, expected) => {
    const output = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';
      const sharedOptions = {};
      const flag = false;
      const key = 'validateInputs';
      export const checkedWorkflow = createWorkflow({ id: 'checked-workflow', ${options} }).commit();
    `);

    expect(output).toContain(expected);
  });

  it('forwards mapping options while retaining the generated mapping activity id', async () => {
    const result = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';
      export const mappedWorkflow = createWorkflow({ id: 'mapped-workflow' })
        .map(({ inputData }) => inputData, {
          id: 'custom-mapping',
          description: 'Custom mapping',
          metadata: { source: 'test' },
        })
        .commit();
    `);

    expect(result).toContain(
      ".map(\"mapping_mapped-workflow_0\", {\n    id: 'custom-mapping',\n    description: 'Custom mapping',\n    metadata: {\n      source: 'test'\n    }\n  })",
    );
  });

  it('injects the helper runtime from the dedicated module into transformed output', async () => {
    const output = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then('fetch-weather');
    `);

    expect(output).toContain('@temporalio/workflow');
    expect(output).toContain('executeChild');
    expect(output).toContain('proxyActivities');
    expect(output).toContain('log');
    expect(output).toContain('sleep');
    expect(output).toContain('class TemporalExecutionEngine');
    expect(output).toContain('function createWorkflow(workflowId, options)');
  });

  it('injects the configured activity timeout into transformed workflows', async () => {
    const output = await transform(`
      import { init } from '@mastra/temporal';

      const { createWorkflow } = init({
        client: undefined,
        taskQueue: 'mastra',
        startToCloseTimeout: '5 minutes',
      });

      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then('fetch-weather');
    `);

    expect(output).toMatch(/createWorkflow\('weather-workflow',\s*\{\s*startToCloseTimeout: '5 minutes'\s*\}\)/);
  });

  // Regression for #31830: a `.sleepUntil(jan1)` identifier was emitted as the bare string "jan1",
  // which the runtime then parsed as a literal date and never invoked as a deadline activity.
  it('rewrites a sleepUntil activity identifier to the activity-reference wrapper', async () => {
    const output = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      const jan1 = async () => new Date(Date.now() + 250);

      export const parent = createWorkflow({ id: 'parent' }).sleepUntil(jan1).commit();
    `);

    expect(output).toMatch(/\.sleepUntil\(\s*\{\s*fn:\s*['"]jan1['"]\s*\}\s*\)/);
    expect(output).not.toMatch(/\.sleepUntil\(\s*['"]jan1['"]\s*\)/);
  });

  it.each([
    ["'2099-01-01T00:00:00.000Z'", /\.sleepUntil\(\s*'2099-01-01T00:00:00\.000Z'\s*\)/],
    ["new Date('2099-01-01T00:00:00.000Z')", /\.sleepUntil\(\s*new Date\('2099-01-01T00:00:00\.000Z'\)\s*\)/],
    ['4070908800000', /\.sleepUntil\(\s*4070908800000\s*\)/],
  ])('keeps the literal sleepUntil argument %s as a direct deadline', async (argument, expected) => {
    const output = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      export const parent = createWorkflow({ id: 'parent' }).sleepUntil(${argument}).commit();
    `);

    expect(output).toMatch(expected);
    expect(output).not.toMatch(/\.sleepUntil\(\s*\{/);
  });

  // Regression for #31056: the options argument (and its custom step id) was dropped for every
  // accepted `.sleep()` / `.sleepUntil()` argument form.
  it.each([
    ['sleep', '5000', /\.sleep\(\s*5000,\s*\{\s*id:\s*['"]delay['"]\s*\}\s*\)/],
    ['sleep', 'getDelay', /\.sleep\(\s*['"]getDelay['"],\s*\{\s*id:\s*['"]delay['"]\s*\}\s*\)/],
    [
      'sleepUntil',
      "'2099-01-01T00:00:00.000Z'",
      /\.sleepUntil\(\s*'2099-01-01T00:00:00\.000Z',\s*\{\s*id:\s*['"]delay['"]\s*\}\s*\)/,
    ],
    [
      'sleepUntil',
      "new Date('2099-01-01T00:00:00.000Z')",
      /\.sleepUntil\(\s*new Date\('2099-01-01T00:00:00\.000Z'\),\s*\{\s*id:\s*['"]delay['"]\s*\}\s*\)/,
    ],
    ['sleepUntil', '4070908800000', /\.sleepUntil\(\s*4070908800000,\s*\{\s*id:\s*['"]delay['"]\s*\}\s*\)/],
    ['sleepUntil', 'jan1', /\.sleepUntil\(\s*\{\s*fn:\s*['"]jan1['"]\s*\},\s*\{\s*id:\s*['"]delay['"]\s*\}\s*\)/],
  ])('forwards .%s(%s) options to the runtime builder', async (method, argument, expected) => {
    const output = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      const getDelay = async () => 10;
      const jan1 = async () => new Date(Date.now() + 250);

      export const parent = createWorkflow({ id: 'parent' }).${method}(${argument}, { id: 'delay' }).commit();
    `);

    expect(output).toMatch(expected);
  });

  it('forwards the id of a local const options binding to the runtime builder', async () => {
    const output = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      const delayOptions = { id: 'delay' };

      export const parent = createWorkflow({ id: 'parent' }).sleep(5000, delayOptions).commit();
    `);

    expect(output).toMatch(/\.sleep\(\s*5000,\s*\{\s*id:\s*['"]delay['"]\s*\}\s*\)/);
  });

  it('forwards only the static id when other options reference imported bindings', async () => {
    const output = await transform(
      `
      import { createWorkflow } from '@mastra/core/workflows';
      import { OWNERS } from './owners.mjs';

      export const parent = createWorkflow({ id: 'parent' })
        .sleep(5000, { id: 'delay', metadata: { owner: OWNERS.dialer } })
        .commit();
    `,
      { 'owners.mjs': "export const OWNERS = { dialer: 'dialer-team' };\n" },
    );

    expect(output).toMatch(/\.sleep\(\s*5000,\s*\{\s*id:\s*['"]delay['"]\s*\}\s*\)/);
    expect(output).not.toMatch(/OWNERS/);
  });

  // The generated module does not keep exports of other modules, so an imported id cannot be
  // forwarded; the build keeps the generated id instead of failing.
  it.each([
    ['sleep', '300000'],
    ['sleepUntil', '4070908800000'],
  ])('builds .%s() whose options id is imported from another module', async (method, argument) => {
    const output = await transform(
      `
      import { createWorkflow } from '@mastra/core/workflows';
      import { SLEEP_IDS, SLEEP_OPTIONS } from './ids.mjs';

      export const parent = createWorkflow({ id: 'parent' })
        .${method}(${argument}, { id: SLEEP_IDS.redial })
        .${method}(${argument}, SLEEP_OPTIONS)
        .commit();
    `,
      {
        'ids.mjs':
          "export const SLEEP_IDS = { redial: 'wait-five-minutes-before-redial' };\n" +
          "export const SLEEP_OPTIONS = { id: 'wait-again' };\n",
      },
    );

    expect(output).toContain(`.${method}(${argument}).${method}(${argument})`);
    expect(output).not.toMatch(/SLEEP_IDS|SLEEP_OPTIONS/);
  });

  it('emits no options argument when .sleep() and .sleepUntil() are called without options', async () => {
    const output = await transform(`
      import { createWorkflow } from '@mastra/core/workflows';

      export const parent = createWorkflow({ id: 'parent' }).sleep(5000).sleepUntil(4070908800000).commit();
    `);

    expect(output).toMatch(/\.sleep\(\s*5000\s*\)/);
    expect(output).toMatch(/\.sleepUntil\(\s*4070908800000\s*\)/);
  });
});
