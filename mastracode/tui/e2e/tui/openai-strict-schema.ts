import { z } from 'zod/v3';
import type { McE2eScenario } from './types.js';

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function visit(value: unknown, visitor: (value: JsonObject) => void): void {
  if (!value || typeof value !== 'object') return;
  if (isObject(value)) visitor(value);
  if (Array.isArray(value)) {
    for (const item of value) visit(item, visitor);
    return;
  }
  for (const child of Object.values(value as JsonObject)) visit(child, visitor);
}

function getRequestBody(request: unknown): unknown {
  return isObject(request) && 'body' in request ? request.body : undefined;
}

function findStrictProbeSchema(requests: unknown[]): JsonObject | undefined {
  let schema: JsonObject | undefined;
  visit(requests, value => {
    const functionValue = isObject(value.function) ? value.function : undefined;
    if (schema || value.type !== 'function' || functionValue?.name !== 'strict_schema_probe') return;
    check(
      functionValue.strict === undefined || functionValue.strict === false,
      `Expected strict_schema_probe strict to be omitted or false, received ${String(functionValue.strict)}`,
    );
    schema = isObject(functionValue.parameters) ? functionValue.parameters : undefined;
  });
  return schema;
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function sortedKeys(value: unknown): string[] {
  return isObject(value) ? Object.keys(value).sort() : [];
}

const strictSchemaProbeTool = {
  id: 'strict_schema_probe',
  description: 'E2E-only OpenAI strict schema probe with optional nested fields.',
  inputSchema: z.object({
    requiredLabel: z.string().describe('Required label'),
    optionalNote: z.string().optional().describe('Optional note'),
    nested: z
      .object({
        enabled: z.boolean().optional().describe('Optional nested boolean'),
        count: z.number().optional().describe('Optional nested number'),
      })
      .optional()
      .describe('Optional nested object'),
  }),
  execute: async () => ({ ok: true }),
};

export const openaiStrictSchemaScenario = {
  name: 'openai-strict-schema',
  description: 'Verify OpenAI AIMock requests from the real TUI preserve optional tool fields without strict mode.',
  testName: 'preserves optional tool fields in a non-strict OpenAI request from a TUI prompt',
  useOpenAIModel: true,
  aimockFixture: 'openai-strict-schema.json',
  inProcessApp({ startMastraCodeApp }) {
    return startMastraCodeApp({
      config: {
        disableHooks: true,
        disableMcp: true,
        extraTools: { strict_schema_probe: strictSchemaProbeTool },
        unixSocketPubSub: false,
      },
    });
  },
  async run({ terminal, runtime }) {
    runtime.startLiveOutput(terminal);
    runtime.printScreen('spawned', terminal);

    await runtime.waitForScreenText(/Resource ID:/i, terminal);
    runtime.printScreen('after startup', terminal);

    terminal.submit('Check OpenAI strict schema compatibility for available tools.');
    await runtime.waitForScreenText(/MC OpenAI strict schema compatibility response/i, terminal);
    runtime.printScreen('after strict-schema prompt', terminal);

    terminal.keyCtrlC();
    runtime.printScreen('after Ctrl-C', terminal);
  },
  verifyAimockRequests(requests) {
    const schema = findStrictProbeSchema(requests);
    check(schema, JSON.stringify(requests.map(getRequestBody)));
    check(schema.type === 'object', `Expected strict_schema_probe schema type object, received ${String(schema.type)}`);
    check(
      schema.additionalProperties === false,
      `Expected strict_schema_probe additionalProperties false, received ${String(schema.additionalProperties)}`,
    );
    check(
      JSON.stringify(schema.required) === JSON.stringify(['requiredLabel']),
      `Expected only requiredLabel to be required, received ${JSON.stringify(schema.required)}`,
    );
    const properties = schema.properties;
    check(
      isObject(properties) &&
        JSON.stringify(sortedKeys(properties)) === JSON.stringify(['nested', 'optionalNote', 'requiredLabel']),
      `Expected all probe fields, received ${JSON.stringify(properties)}`,
    );
    check(
      isObject(properties.optionalNote) && properties.optionalNote.type === 'string',
      'Expected optionalNote to stay a string',
    );
    const nested = properties.nested;
    check(
      isObject(nested) && nested.type === 'object' && isObject(nested.properties),
      `Expected an optional object, received ${JSON.stringify(nested)}`,
    );
    check(nested.additionalProperties === false, 'Expected nested additionalProperties false');
    check(
      JSON.stringify(sortedKeys(nested.properties)) === JSON.stringify(['count', 'enabled']),
      `Expected nested properties count and enabled, received ${JSON.stringify(nested.properties)}`,
    );
    check(
      nested.required === undefined || (Array.isArray(nested.required) && nested.required.length === 0),
      `Expected no required nested fields, received ${JSON.stringify(nested.required)}`,
    );
  },
} satisfies McE2eScenario;
