import { stepCountIs } from '@internal/ai-sdk-v5';
import { it, expect } from 'vitest';
import { z } from 'zod/v4';
import { runLoopScenario, useLoopScenarioAimock, describeForAllEngines } from '../aimock-scenario';

/**
 * Regression class: structured output schema validation failures.
 *
 * When the model returns JSON that violates the schema, the stream should
 * emit an error chunk with detailed validation information. This pins the
 * error path for structured output validation, ensuring consumers get
 * actionable error messages.
 */
describeForAllEngines('AIMock loop scenario: structured output validation failure', engine => {
  const getMock = useLoopScenarioAimock();

  it('emits error chunk with validation details and rejects the object promise when schema validation fails', async () => {
    const schema = z.object({
      name: z.string().min(3),
      age: z.number().positive(),
      email: z.string().email(),
    });

    const { chunks, output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      // Agents now resolve the shared stability error processors, whose retry would change the
      // request/step counts this case asserts. Opt out to keep its subject under test.
      errorProcessors: [],
      prompt: 'Extract user data from the text.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      collectChunks: true,
      fixtures: llm => {
        // Model returns invalid JSON that violates schema constraints
        llm.on({ endpoint: 'chat' }, { content: '{"name":"Jo","age":-5,"email":"invalid"}' });
      },
    });

    // Should have an error chunk with validation details
    const errorChunk = chunks?.find(c => c?.type === 'error');
    expect(errorChunk).toBeDefined();

    const errorMessage = (errorChunk?.payload?.error as Error)?.message || '';
    expect(errorMessage).toContain('Structured output validation failed');

    // Should include field-specific validation errors
    expect(errorMessage).toContain('name');
    expect(errorMessage).toContain('age');
    expect(errorMessage).toContain('email');

    // The object promise rejects with the same validation error instead of resolving.
    const object = (output as unknown as { object: Promise<unknown> }).object;
    await expect(object).rejects.toThrow('Structured output validation failed');

    // COR-1547 (D1): every engine fails the step on the failure, as plain does. The model is called
    // once (no model retry or fallback for a validation failure), and the error precedes the step's end.
    expect(requests).toHaveLength(1);
    const types = chunks.map(chunk => chunk.type);
    expect(types.filter(type => type === 'error')).toHaveLength(1);
    expect(types.indexOf('error')).toBeLessThan(types.indexOf('step-finish'));
    expect(await output.finishReason).toBe('error');
  });

  // COR-1547 (D1): an error processor that asks for a retry gets one, as on plain, and the retried
  // answer becomes the object.
  it('retries the model when an error processor asks for it after a validation failure', async () => {
    const schema = z.object({ name: z.string().min(3) });
    const seen: string[] = [];

    const { output, requests } = await runLoopScenario({
      engine,
      llm: getMock(),
      errorProcessors: [
        {
          id: 'retry-invalid-structured-output',
          processAPIError: ({ error, retryCount }) => {
            seen.push((error as Error).message);
            return retryCount === 0 ? { retry: true } : undefined;
          },
        },
      ],
      prompt: 'Extract the name.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      fixtures: llm => {
        llm.on({ endpoint: 'chat', sequenceIndex: 0 }, { content: '{"name":"Jo"}' });
        llm.on({ endpoint: 'chat', sequenceIndex: 1 }, { content: '{"name":"Joanna"}' });
      },
    });

    expect(await output.object).toEqual({ name: 'Joanna' });
    expect(requests).toHaveLength(2);
    expect(seen).toEqual([expect.stringContaining('Structured output validation failed')]);
  });

  it('successfully parses valid structured output from streaming response', async () => {
    const schema = z.object({
      title: z.string(),
      description: z.string(),
    });

    const { output } = await runLoopScenario({
      engine,
      llm: getMock(),
      // Agents now resolve the shared stability error processors, whose retry would change the
      // request/step counts this case asserts. Opt out to keep its subject under test.
      errorProcessors: [],
      prompt: 'Generate a product description.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      fixtures: llm => {
        // Model returns valid JSON
        llm.on({ endpoint: 'chat' }, { content: '{"title":"Product","description":"Great product"}' });
      },
    });

    // Should successfully parse the JSON
    const object = await (output as unknown as { object: Promise<unknown> }).object;
    expect(object).toEqual({
      title: 'Product',
      description: 'Great product',
    });
  });

  it('provides nested field path in validation error', async () => {
    const schema = z.object({
      user: z.object({
        profile: z.object({
          age: z.number().min(18),
        }),
      }),
    });

    const { chunks } = await runLoopScenario({
      engine,
      llm: getMock(),
      // Agents now resolve the shared stability error processors, whose retry would change the
      // request/step counts this case asserts. Opt out to keep its subject under test.
      errorProcessors: [],
      prompt: 'Extract nested user data.',
      stopWhen: stepCountIs(1),
      structuredOutput: { schema },
      collectChunks: true,
      fixtures: llm => {
        llm.on({ endpoint: 'chat' }, { content: '{"user":{"profile":{"age":15}}}' });
      },
    });

    const errorChunk = chunks?.find(c => c?.type === 'error');
    expect(errorChunk).toBeDefined();

    const errorMessage = (errorChunk?.payload?.error as Error)?.message || '';
    // Should include the nested path
    expect(errorMessage).toContain('user');
    expect(errorMessage).toContain('profile');
    expect(errorMessage).toContain('age');
  });
});
