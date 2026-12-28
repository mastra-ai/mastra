import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildTemporalActivitiesModule, collectTemporalActivityBindings } from './activities';

function stripInlineSourceMap(code: string): string {
  return code.replace(/\n\/\/# sourceMappingURL=data:application\/json[^\n]*\n?$/, '');
}

async function transformWithBindings(source: string) {
  const directory = await mkdtemp(path.join(tmpdir(), 'temporal-activities-transform-'));
  const inputPath = path.join(directory, 'activities.mjs');
  await writeFile(inputPath, source);

  const { outputPath, activityBindings } = await buildTemporalActivitiesModule(inputPath, directory, 'activities.mjs');
  return {
    output: stripInlineSourceMap(await readFile(outputPath, 'utf-8')),
    activityBindings,
  };
}

async function transform(source: string): Promise<string> {
  return (await transformWithBindings(source)).output;
}

describe('activity transform', () => {
  it.each(['weather-workflow'])('matches fixture output for %s', async fixtureName => {
    const inputPath = fileURLToPath(new URL(`./__fixtures__/activities/${fixtureName}/input.mjs`, import.meta.url));
    const outputPath = fileURLToPath(new URL(`./__fixtures__/activities/${fixtureName}/output.js`, import.meta.url));
    const expected = await readFile(outputPath, 'utf-8');
    const directory = await mkdtemp(path.join(tmpdir(), 'temporal-activities-fixture-'));

    const { outputPath: resultPath } = await buildTemporalActivitiesModule(inputPath, directory, 'activities.mjs');
    const output = stripInlineSourceMap(await readFile(resultPath, 'utf-8'));

    expect(output).toBe(expected);
  });

  it('collects hoisted and inline activity bindings by export name and step id', () => {
    const bindings = collectTemporalActivityBindings(
      `
        import { createStep, createWorkflow } from '@mastra/core/workflows';

        const fetchWeather = createStep({ id: 'fetch-weather', execute: async () => ({}) });
        export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then(fetchWeather).then(
          createStep({ id: 'save-activities', execute: async () => ({}) }),
        );
      `,
      '/virtual/weather-workflow.mjs',
    );

    expect(bindings).toEqual([
      { exportName: 'fetchWeather', stepId: 'fetch-weather' },
      { exportName: 'saveActivities', stepId: 'save-activities' },
    ]);
  });

  it('collects activity bindings for steps initialized from factory functions', () => {
    const bindings = collectTemporalActivityBindings(
      `
        import { createStep, createWorkflow } from '@mastra/core/workflows';

        function createPlanActivities() {
          return createStep({ id: 'plan-activities', execute: async () => ({}) });
        }

        const planActivities = createPlanActivities();
        export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then(planActivities);
      `,
      '/virtual/weather-workflow.mjs',
    );

    expect(bindings).toEqual([{ exportName: 'planActivities', stepId: 'plan-activities' }]);
  });

  it('preserves factory functions when extracting their initialized steps', async () => {
    const output = await transform(`
      import { createStep, createWorkflow } from '@mastra/core/workflows';

      export function createPlanActivities() {
        return createStep({ id: 'plan-activities', execute: async () => ({ ok: true }) });
      }

      const planActivities = createPlanActivities();
      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then(planActivities);
    `);

    expect(output).toContain('function createPlanActivities()');
    expect(output).toContain('return createStep({');
    expect(output).toContain('const planActivities = createPlanActivities();');
    expect(output).not.toContain('const createPlanActivities = createStep({');
    expect(output).not.toContain('createWorkflow');
  });

  it('generates Standard Schema suspend-payload validation', async () => {
    const output = await transform(`
      import { createStep } from '@mastra/core/workflows';

      export const approval = createStep({
        id: 'approval',
        suspendSchema: {
          '~standard': {
            version: 1,
            vendor: 'test',
            validate: value => ({ value }),
          },
        },
        execute: async ({ suspend }) => suspend({ reason: 'approval' }),
      });
    `);

    expect(output).toContain("schema['~standard'].validate(value)");
    expect(output).toContain("'issues' in result");
  });

  it('uses a local mastra binding in the injected helper', async () => {
    const output = await transform(`
      import { createStep } from '@mastra/core/workflows';

      const mastra = { getAgent() { return null; } };
      export const fetchWeather = createStep({ id: 'fetch-weather', execute: async () => ({ ok: true }) });
    `);

    expect(output).toMatch(
      /executeTemporalStep\(args, \{[\s\S]*\.\.\.withRequestContext\(params, args\),[\s\S]*mastra[\s\S]*\}\)/,
    );
    expect(output).not.toMatch(/await import\(/);
    expect(output).toContain('const fetchWeather = createStep({');
  });

  it('avoids collisions with source bindings named RequestContext', async () => {
    const output = await transform(`
      import { createStep } from '@mastra/core/workflows';

      const RequestContext = 'source binding';
      export const fetchWeather = createStep({
        id: 'fetch-weather',
        execute: async ({ requestContext }) => ({ value: RequestContext, tenantId: requestContext.get('tenantId') }),
      });
    `);

    expect(output).toContain("const RequestContext = 'source binding'");
    expect(output).toMatch(/import\s*\{\s*RequestContext as [A-Za-z_$][\w$]*\s*\}\s*from\s*["']@mastra\/core\/di["']/);
  });

  it('keeps supporting declarations needed by extracted activities while stripping workflow setup', async () => {
    const output = await transform(`
      import { z } from 'zod';
      import { createStep, createWorkflow } from '@mastra/core/workflows';
      import { init } from '@mastra/temporal';

      const mastra = { getAgent() { return null; } };
      const schema = z.object({ city: z.string() });
      function formatCity(city) {
        return city.toUpperCase();
      }

      const { createWorkflow: fromInit } = init({});
      export const fetchWeather = createStep({
        id: 'fetch-weather',
        inputSchema: schema,
        execute: async ({ inputData }) => ({ city: formatCity(inputData.city) }),
      });
      export const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then(fetchWeather);
    `);

    expect(output).toMatch(/import\s*\{\s*z\s*\}\s*from\s*["']zod["']/);
    expect(output).toContain('const schema = z.object');
    expect(output).toContain('function formatCity(city)');
    expect(output).toContain('const fetchWeather = createStep({');
    expect(output).not.toContain('@mastra/temporal');
    expect(output).not.toContain('createWorkflow({ id: "weather-workflow" })');
  });

  it('extracts callback mappings as generated activities with supporting declarations', async () => {
    const { output, activityBindings } = await transformWithBindings(`
      import { createWorkflow } from '@mastra/core/workflows';
      import { format } from 'node:util';

      const double = value => format('%d', value * 2);
      export const mappedWorkflow = createWorkflow({ 'id': 'mapped-workflow' })
        .map(({ inputData, getInitData }) => ({
          doubled: double(inputData.value),
          initial: getInitData().value,
        }), {
          id: 'custom-mapping',
          description: 'Custom mapping',
          metadata: { source: 'test' },
        })
        .commit();
    `);

    expect(output).toContain("from 'node:util'");
    expect(output).toContain('const double =');
    expect(output).toMatch(/const mappingMappedWorkflow0[\s\S]*export \{ mappingMappedWorkflow0 \}/);
    expect(output).toContain('getInitData: () => initData');
    expect(output).toContain('requestContext');
    expect(output).toContain('runId');
    expect(output).toContain('resourceId');
    expect(output).toContain('workflowId');
    expect(output).not.toContain('const mappedWorkflow =');
    expect(activityBindings).toContainEqual({
      exportName: 'mappingMappedWorkflow0',
      stepId: 'mapping_mapped-workflow_0',
    });
  });

  it('extracts referenced and async mappings with distinct collision-safe exports', async () => {
    const { output, activityBindings } = await transformWithBindings(`
      import { createWorkflow } from '@mastra/core/workflows';

      const mappingMappedWorkflow0 = 'reserved';
      async function mapValue({ inputData, getInitData }) {
        return { value: inputData.value, initial: getInitData().value };
      }
      export const mappedWorkflow = createWorkflow({ id: 'mapped-workflow' })
        .map(mapValue)
        .map(async ({ inputData }) => ({ value: inputData.value * 2 }))
        .commit();
    `);

    expect(output).toContain('async function mapValue');
    expect(output).toContain('const mappingMappedWorkflow01 = async');
    expect(output).toContain('const mappingMappedWorkflow1 = async');
    expect(activityBindings).toEqual(
      expect.arrayContaining([
        { exportName: 'mappingMappedWorkflow01', stepId: 'mapping_mapped-workflow_0' },
        { exportName: 'mappingMappedWorkflow1', stepId: 'mapping_mapped-workflow_1' },
      ]),
    );
  });

  it('rejects unresolved and mutable mapping callback identifiers', async () => {
    await expect(
      transform(`
        import { createWorkflow } from '@mastra/core/workflows';
        export const mappedWorkflow = createWorkflow({ id: 'mapped-workflow' })
          .map(missingMapping)
          .commit();
      `),
    ).rejects.toThrow('requires an inline function or a statically declared function identifier');

    await expect(
      transform(`
        import { createWorkflow } from '@mastra/core/workflows';
        let mapping = ({ inputData }) => inputData;
        mapping = ({ inputData }) => ({ value: inputData.value * 2 });
        export const mappedWorkflow = createWorkflow({ id: 'mapped-workflow' })
          .map(mapping)
          .commit();
      `),
    ).rejects.toThrow('requires an inline function or a statically declared function identifier');
  });

  it('removes workflow exports and other references from generated activities modules', async () => {
    const output = await transform(`
      import { createStep, createWorkflow } from '@mastra/core/workflows';

      const mastra = { getAgent() { return null; } };
      const fetchWeather = createStep({ id: 'fetch-weather', execute: async () => ({ ok: true }) });
      const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then(fetchWeather);

      export { fetchWeather, weatherWorkflow };
    `);

    expect(output).toContain('const fetchWeather = createStep({');
    expect(output).toMatch(/export\s*(const\s+fetchWeather\s*=|\{[\s\S]*fetchWeather[\s\S]*\})/);
    expect(output).not.toContain('weatherWorkflow');
    expect(output).not.toContain('createWorkflow');
  });

  it('keeps a local mastra binding without exporting it', async () => {
    const output = await transform(`
      import { createStep } from '@mastra/core/workflows';

      export const mastra = { getAgent() { return null; } };
      export const fetchWeather = createStep({ id: 'fetch-weather', execute: async () => ({ ok: true }) });
    `);

    expect(output).toContain('const mastra =');
    expect(output).not.toMatch(/export\s+(const|\{)\s*mastra/);
    expect(output).toMatch(
      /executeTemporalStep\(args, \{[\s\S]*\.\.\.withRequestContext\(params, args\),[\s\S]*mastra[\s\S]*\}\)/,
    );
  });

  it('builds an entry that re-exports its Mastra instance under another name', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'temporal-activities-aliased-reexport-'));
    await writeFile(
      path.join(directory, 'app.mjs'),
      `
        import { createStep, createWorkflow } from '@mastra/core/workflows';
        const fetchWeather = createStep({ id: 'fetch-weather', execute: async () => ({ ok: true }) });
        const weatherWorkflow = createWorkflow({ id: 'weather-workflow' }).then(fetchWeather).commit();
        export const app = { workflows: { weatherWorkflow } };
      `,
    );
    const entryPath = path.join(directory, 'index.mjs');
    await writeFile(
      entryPath,
      `
        import { createStep } from '@mastra/core/workflows';
        export { app as mastra } from './app.mjs';
        export const sendReport = createStep({ id: 'send-report', execute: async () => ({ ok: true }) });
      `,
    );

    const { outputPath } = await buildTemporalActivitiesModule(entryPath, directory, 'activities.mjs');
    const output = stripInlineSourceMap(await readFile(outputPath, 'utf-8'));

    expect(output).toContain('sendReport');
    expect(output).not.toContain('__getTemporalMastra');
  });
});
