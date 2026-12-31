import { expect, it } from 'vitest';
import { openaiStrictSchemaScenario } from '../../../e2e/tui/openai-strict-schema.js';

it('rejects strict mode on the captured probe even when its optional fields are intact', () => {
  const probe = {
    name: 'strict_schema_probe',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['requiredLabel'],
      properties: {
        requiredLabel: { type: 'string' },
        optionalNote: { type: 'string' },
        nested: {
          type: 'object',
          additionalProperties: false,
          properties: { enabled: { type: 'boolean' }, count: { type: 'number' } },
        },
      },
    },
  };
  function verify(tool: typeof probe & { strict?: boolean }) {
    openaiStrictSchemaScenario.verifyAimockRequests([{ body: { tools: [{ type: 'function', function: tool }] } }]);
  }

  verify(probe);
  verify({ ...probe, strict: false });
  expect(() => verify({ ...probe, strict: true })).toThrow('strict_schema_probe strict');
});
