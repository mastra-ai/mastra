import type { ProviderDefinedTool } from '@internal/external-types';
/* eslint-disable @typescript-eslint/no-unused-vars */
import { assertType, describe, expectTypeOf, it } from 'vitest';
import { z as z3 } from 'zod/v3';
import { z } from 'zod/v4';
import type { RequestContext } from '../request-context';
import type { PublicSchema, StandardSchemaWithJSON } from '../schema';
import { createTool, webSearchTool } from '../tools';
import { Agent } from './agent';
import type { AgentExecutionOptions, PublicAgentExecutionOptions } from './agent.types';
import { TypeDetector } from './message-list';
import type { AIV7Type } from './message-list/types';
import type { AgentConfig } from './types';

/**
 * Type tests for Agent configuration types
 *
 * Issue #9657: defaultOptions.structuredOutput should accept Zod schemas
 */

declare const standardSchema: StandardSchemaWithJSON<{ date: string }, { date: Date }>;

describe('Parsed structured output (#32981)', () => {
  const agent = new Agent({ id: 'events', name: 'Events', instructions: 'Extract events', model: 'openai/gpt-5' });

  it('requires categories filled by a Zod v3 default', async () => {
    const schema = z3.object({ secondaryCategories: z3.array(z3.string()).default([]) });
    const result = await agent.generate('Categorize the article', { structuredOutput: { schema } });
    expectTypeOf(result.object.secondaryCategories).toEqualTypeOf<string[]>();
  });

  it('returns defaulted and transformed fields across generation, streaming and resume', async () => {
    const schema = z.object({
      tags: z.array(z.string()).default([]),
      date: z.string().transform(value => new Date(value)),
    });

    const options = { structuredOutput: { schema } };
    type Output = z.output<typeof schema>;

    expectTypeOf((await agent.generate('Extract the event', options)).object).toEqualTypeOf<Output>();
    expectTypeOf((await agent.resumeGenerate({}, options)).object).toEqualTypeOf<Output>();
    const stream = await agent.stream('Extract the event', {
      ...options,
      onChunk(chunk) {
        if (chunk.type === 'object') expectTypeOf(chunk.object.date).toEqualTypeOf<string | undefined>();
      },
    });
    expectTypeOf(await stream.object).toEqualTypeOf<Output>();
    expectTypeOf(stream.objectStream).toEqualTypeOf<
      import('node:stream/web').ReadableStream<Partial<z.input<typeof schema>>>
    >();
    const chunk = (await stream.fullStream.getReader().read()).value;
    if (chunk?.type === 'object') expectTypeOf(chunk.object.date).toEqualTypeOf<string | undefined>();
    if (chunk?.type === 'object-result') expectTypeOf(chunk.object).toEqualTypeOf<Output>();
    expectTypeOf(await (await agent.resumeStream({}, options)).object).toEqualTypeOf<Output>();
    expectTypeOf(await (await agent.streamUntilIdle('Extract the event', options)).object).toEqualTypeOf<Output>();
    expectTypeOf(await (await agent.resumeStreamUntilIdle({}, options)).object).toEqualTypeOf<Output>();
  });

  it('infers the decoded Standard Schema output', async () => {
    const result = await agent.generate('Extract the date', { structuredOutput: { schema: standardSchema } });
    expectTypeOf(result.object).toEqualTypeOf<{ date: Date }>();
  });

  it('accepts a JSON Schema with an explicit result type', async () => {
    const result = await agent.generate<{ score: number }>('Score the article', {
      structuredOutput: { schema: { type: 'object', properties: { score: { type: 'number' } } } },
    });

    expectTypeOf(result.object).toEqualTypeOf<{ score: number }>();
  });

  it('checks fallbacks against the explicit output type', async () => {
    const schema = z3.object({ date: z3.string().transform(value => new Date(value)) });
    const result = await agent.generate<{ date: Date }>('Extract the date', {
      structuredOutput: { schema, errorStrategy: 'fallback', fallbackValue: { date: new Date(0) } },
    });

    expectTypeOf(result.object).toEqualTypeOf<{ date: Date }>();
    await agent.generate<{ date: Date }>('Extract the date', {
      // @ts-expect-error A fallback must already be decoded.
      structuredOutput: { schema, errorStrategy: 'fallback', fallbackValue: { date: '1970-01-01' } },
    });
  });
});

describe('Agent Type Tests', () => {
  describe('Issue #9657: defaultOptions.structuredOutput should accept Zod schemas', () => {
    it('should allow Zod schema in AgentExecutionOptions.structuredOutput when OUTPUT is specified', () => {
      const mySchema = z.object({
        status: z.enum(['error', 'success', 'pending']),
        message: z.string(),
      });

      // When OUTPUT is explicitly specified, structuredOutput.schema should accept that schema
      // This works correctly because the generic parameter is specified
      const options: AgentExecutionOptions<z.infer<typeof mySchema>> = {
        structuredOutput: {
          schema: mySchema,
        },
      };

      expectTypeOf(options.structuredOutput.schema).toExtend<NonNullable<PublicSchema<z.infer<typeof mySchema>>>>();
    });

    it('should allow Zod schema in defaultOptions.structuredOutput (AgentConfig)', () => {
      const mySchema = z.object({
        result: z.string(),
        confidence: z.number(),
      });

      // Issue #9657: This should compile without errors
      // When defaultOptions is used in AgentConfig, it should accept any valid OutputSchema
      // for the structuredOutput.schema property

      const config: Pick<AgentConfig<any, any, z.infer<typeof mySchema>>, 'defaultOptions'> = {
        defaultOptions: {
          structuredOutput: {
            schema: mySchema,
          },
        },
      };

      // The schema should accept any PublicSchema type
      expectTypeOf(
        (config.defaultOptions as AgentExecutionOptions<z.infer<typeof mySchema>>).structuredOutput.schema!,
      ).toExtend<NonNullable<PublicSchema<z.infer<typeof mySchema>>>>();
    });

    it('should accept PublicSchema types in structuredOutput.schema after fix', () => {
      // PublicSchema includes: ZodType (v3/v4), Schema, JSONSchema7, StandardSchemaWithJSON
      // After the fix, defaultOptions.structuredOutput.schema should accept all of these

      const zodSchema = z.object({ name: z.string() });

      // This tests that Zod schemas are valid PublicSchema types
      expectTypeOf<typeof zodSchema>().toExtend<PublicSchema>();

      // Test with a discriminated union (from the original issue)

      const zodDiscriminatedUnion = z.discriminatedUnion('status', [
        z.object({ status: z.literal('success'), data: z.string() }),
        z.object({ status: z.literal('error'), error: z.string() }),
      ]);
      expectTypeOf<typeof zodDiscriminatedUnion>().toExtend<PublicSchema>();
    });

    it('should allow any PublicSchema in AgentConfig.defaultOptions.structuredOutput.schema', () => {
      // The fix changes AgentConfig.defaultOptions to use AgentExecutionOptions<PublicSchema>
      // instead of AgentExecutionOptions (which defaults OUTPUT to undefined)

      // AgentExecutionOptions<PublicSchema> should have schema: PublicSchema
      type OptionsWithPublicSchema = AgentExecutionOptions<PublicSchema>;
      type StructuredOutputType = NonNullable<OptionsWithPublicSchema['structuredOutput']>;
      type SchemaType = StructuredOutputType['schema'];

      // After fix: SchemaType is `PublicSchema` (accepts Zod schemas, JSONSchema7, etc.)
      expectTypeOf<SchemaType>().toExtend<NonNullable<PublicSchema<any>>>();
    });
  });

  describe('requestContextSchema type inference', () => {
    it('should type requestContext in instructions function based on requestContextSchema', () => {
      const config: AgentConfig<
        'test-agent',
        Record<string, never>,
        undefined,
        { userId: string; tenantId: string }
      > = {
        id: 'test-agent',
        name: 'Test Agent',
        model: {} as any,
        requestContextSchema: z.object({
          userId: z.string(),
          tenantId: z.string(),
        }),
        instructions: ({ requestContext }) => {
          // Verify requestContext is typed
          expectTypeOf(requestContext).toEqualTypeOf<RequestContext<{ userId: string; tenantId: string }>>();

          // Verify get() returns the correct type
          const userId = requestContext.get('userId');
          expectTypeOf(userId).toEqualTypeOf<string>();

          // Verify .all returns the typed object
          const all = requestContext.all;
          expectTypeOf(all).toEqualTypeOf<{ userId: string; tenantId: string }>();

          return 'You are a helpful assistant';
        },
      };

      expectTypeOf(config.id).toEqualTypeOf<'test-agent'>();
    });

    it('should type requestContext in tools function based on requestContextSchema', () => {
      const config: AgentConfig<
        'test-agent',
        Record<string, never>,
        undefined,
        { featureFlags: { enableSearch: boolean } }
      > = {
        id: 'test-agent',
        name: 'Test Agent',
        model: {} as any,
        requestContextSchema: z.object({
          featureFlags: z.object({
            enableSearch: z.boolean(),
          }),
        }),
        instructions: 'You are a helpful assistant',
        tools: ({ requestContext }) => {
          // Verify requestContext is typed
          expectTypeOf(requestContext).toEqualTypeOf<RequestContext<{ featureFlags: { enableSearch: boolean } }>>();

          // Verify get() returns the correct type
          const flags = requestContext.get('featureFlags');
          expectTypeOf(flags).toEqualTypeOf<{ enableSearch: boolean }>();

          return {};
        },
      };

      expectTypeOf(config.id).toEqualTypeOf<'test-agent'>();
    });

    it('should type requestContext in skills function based on requestContextSchema', () => {
      // No explicit TRequestContext generic — the type must be inferred from
      // requestContextSchema so a regression to RequestContext<unknown> fails.
      new Agent({
        id: 'test-agent',
        name: 'Test Agent',
        model: {} as any,
        requestContextSchema: z.object({
          documentId: z.string(),
          userId: z.string(),
        }),
        instructions: 'You are a helpful assistant',
        skills: ({ requestContext }) => {
          // Verify requestContext is typed
          expectTypeOf(requestContext).toEqualTypeOf<RequestContext<{ documentId: string; userId: string }>>();

          // Verify get() returns the correct type
          const documentId = requestContext.get('documentId');
          expectTypeOf(documentId).toEqualTypeOf<string>();

          // Verify unknown keys are rejected on the strict API
          // @ts-expect-error - key does not exist in the request context schema
          requestContext.get('nonexistentKey');

          // Runtime-only keys are available through the open-map escape hatch
          const raw = requestContext.getRaw('nonexistentKey');
          expectTypeOf(raw).toEqualTypeOf<unknown>();

          return [];
        },
      });
    });

    it('should keep a schema-typed agent assignable to Agent (issue #21286)', () => {
      const schemaAgent = new Agent({
        id: 'schema-agent',
        name: 'Schema Agent',
        model: {} as any,
        instructions: 'You are a helpful assistant',
        requestContextSchema: z.object({
          tenantTier: z.enum(['free', 'pro']).optional(),
          verbose: z.boolean().optional(),
        }),
      });

      // Generic helpers typed as bare `Agent` must accept schema-narrowed agents.
      expectTypeOf(schemaAgent).toExtend<Agent>();

      const driveAgent = (_agent: Agent): Promise<void> => Promise.resolve();
      void driveAgent(schemaAgent);
    });
  });

  describe('Issue #16732: AgentExecutionOptions<undefined> should not require structuredOutput', () => {
    it('should allow AgentExecutionOptions<undefined> without structuredOutput', () => {
      assertType<AgentExecutionOptions<undefined>>({ maxSteps: 50 });
    });

    it('should allow PublicAgentExecutionOptions<undefined> without structuredOutput', () => {
      assertType<PublicAgentExecutionOptions<undefined>>({ maxSteps: 50 });
    });

    it('should allow AgentExecutionOptions<null> without structuredOutput', () => {
      assertType<AgentExecutionOptions<null>>({ maxSteps: 50 });
    });

    it('should still require structuredOutput for an object OUTPUT', () => {
      const schema = z.object({ value: z.string() });
      // @ts-expect-error structuredOutput is required when OUTPUT is an object
      assertType<AgentExecutionOptions<{ value: string }>>({ maxSteps: 50 });
      assertType<AgentExecutionOptions<{ value: string }>>({
        maxSteps: 50,
        structuredOutput: { schema },
      });
    });

    it('should not require structuredOutput for a nullable union (T | undefined)', () => {
      // NonNullable<string | undefined> is `string`, which is not an object type,
      // so structuredOutput stays optional for the nullable-union case.
      assertType<AgentExecutionOptions<string | undefined>>({ maxSteps: 50 });
    });
  });

  // Editor ownership is enforced via the `TEditor` generic inferred at
  // `new Agent({...})` from the literal `editor` property. Annotating a value
  // as the bare `AgentConfig` (default `TEditor`) intentionally does NOT narrow
  // ownership, so these tests construct agents to exercise inference.
  describe('editor config ownership', () => {
    it('requires instructions when editor is absent', () => {
      // @ts-expect-error - instructions is required when not owned by the editor
      new Agent({ id: 'a', name: 'A', model: {} as any });
    });

    it('requires instructions when editor is false (nothing owned)', () => {
      new Agent({ id: 'a', name: 'A', model: {} as any, editor: false, instructions: 'hi', tools: {} });

      // @ts-expect-error - instructions still required when editor is false
      new Agent({ id: 'a', name: 'A', model: {} as any, editor: false });
    });

    it('forbids instructions in code when editor owns instructions', () => {
      new Agent({ id: 'a', name: 'A', model: {} as any, editor: { instructions: true }, tools: {} });

      new Agent({
        id: 'a',
        name: 'A',
        model: {} as any,
        editor: { instructions: true },
        // @ts-expect-error - instructions are owned by the editor, code must not set them
        instructions: 'hi',
      });
    });

    it('forbids tools in code when editor owns tool membership', () => {
      new Agent({ id: 'a', name: 'A', model: {} as any, editor: { tools: true }, instructions: 'hi' });

      new Agent({
        id: 'a',
        name: 'A',
        model: {} as any,
        editor: { tools: true },
        instructions: 'hi',
        // @ts-expect-error - tool membership is owned by the editor, code must not set tools
        tools: {},
      });
    });

    it('keeps tools code-owned in descriptions-only mode', () => {
      // description-only editing leaves tool membership in code, so tools stay allowed
      new Agent({
        id: 'a',
        name: 'A',
        model: {} as any,
        editor: { tools: { description: true } },
        instructions: 'hi',
        tools: {},
      });
    });

    it('forbids both fields when editor owns instructions and tools', () => {
      new Agent({ id: 'a', name: 'A', model: {} as any, editor: { instructions: true, tools: true } });

      new Agent({
        id: 'a',
        name: 'A',
        model: {} as any,
        editor: { instructions: true, tools: true },
        // @ts-expect-error - both fields owned by the editor
        instructions: 'hi',
      });
    });
  });

  describe('Issue #20201: tool-approval resume methods expose a typed `model` override', () => {
    // `resumeStream`/`resumeGenerate` already accept and consume a per-resume `model`
    // override, but the public approve/decline entry points previously omitted it from
    // their option types — forcing callers to cast past the signature (the source even
    // carried a `// @ts-expect-error - the types here are wrong`). A `model` key on the
    // options literal must now type-check against each method's parameter type; without
    // the fix these object literals fail excess-property checking.
    const agent = new Agent({ id: 'a', name: 'A', model: {} as any, instructions: 'hi' });

    it('accepts `model` on approveToolCall / declineToolCall (stream)', () => {
      const approve: Parameters<typeof agent.approveToolCall>[0] = { runId: 'r', model: {} as any };
      const decline: Parameters<typeof agent.declineToolCall>[0] = { runId: 'r', model: {} as any };
      assertType<string>(approve.runId);
      assertType<string>(decline.runId);
    });

    it('accepts `model` on approveToolCallGenerate / declineToolCallGenerate (generate)', () => {
      const approve: Parameters<typeof agent.approveToolCallGenerate>[0] = { runId: 'r', model: {} as any };
      const decline: Parameters<typeof agent.declineToolCallGenerate>[0] = { runId: 'r', model: {} as any };
      assertType<string>(approve.runId);
      assertType<string>(decline.runId);
    });
  });

  describe('Issue #15229: `AgentConfig.tools` rejects plain functions as individual entries', () => {
    // `ProviderDefinedTool`'s v5 branch is all-optional with an index signature, which made
    // any value — including a bare function — satisfy `ToolsInput`. Nested resolvers like
    // `tools: { myTool: () => realTool }` compiled but crashed at runtime in `listTools()`.
    const realTool = createTool({
      id: 'real-tool',
      description: 'a real tool',
      inputSchema: z.object({ q: z.string() }),
      execute: async () => ({ ok: true }),
    });

    it('rejects a function entry that returns a valid tool', () => {
      const config: AgentConfig = {
        id: 'a',
        name: 'A',
        model: {} as any,
        instructions: 'hi',
        // @ts-expect-error - per-entry resolver functions are not tools
        tools: { myTool: () => realTool },
      };
      assertType<string>(config.name!);
    });

    it('rejects a function entry that returns a non-tool value', () => {
      const config: AgentConfig = {
        id: 'a',
        name: 'A',
        model: {} as any,
        instructions: 'hi',
        // @ts-expect-error - per-entry resolver functions are not tools
        tools: { myTool: () => 42 },
      };
      assertType<string>(config.name!);
    });

    it('rejects an async function entry', () => {
      const config: AgentConfig = {
        id: 'a',
        name: 'A',
        model: {} as any,
        instructions: 'hi',
        // @ts-expect-error - per-entry resolver functions are not tools
        tools: { myTool: async () => ({}) },
      };
      assertType<string>(config.name!);
    });

    it('accepts a static tool entry', () => {
      const config: AgentConfig = {
        id: 'a',
        name: 'A',
        model: {} as any,
        instructions: 'hi',
        tools: { myTool: realTool },
      };
      assertType<string>(config.name!);
    });

    it('accepts the webSearchTool placeholder as an entry', () => {
      const config: AgentConfig = {
        id: 'a',
        name: 'A',
        model: {} as any,
        instructions: 'hi',
        tools: { searchTheWeb: webSearchTool },
      };
      assertType<string>(config.name!);
    });

    it('accepts a provider-defined tool entry', () => {
      const config: AgentConfig = {
        id: 'a',
        name: 'A',
        model: {} as any,
        instructions: 'hi',
        tools: {
          googleSearch: {
            type: 'provider-defined',
            id: 'google.google_search',
            args: {},
          } as any as ProviderDefinedTool & {
            id: string;
          },
        },
      };
      assertType<string>(config.name!);
    });

    it('still accepts a whole-map resolver on `tools`', () => {
      const config: AgentConfig = {
        id: 'a',
        name: 'A',
        model: {} as any,
        instructions: 'hi',
        tools: () => ({ myTool: realTool }),
      };
      assertType<string>(config.name!);
    });
  });

  describe('agent scopes', () => {
    it('accepts scopes on every entry point and on the Agent config', () => {
      type Stream = AgentExecutionOptions<undefined>;
      type Generate = PublicAgentExecutionOptions<undefined>;
      type Network = NonNullable<Parameters<Agent['network']>[1]>;
      type SendMessage = Parameters<Agent['sendMessage']>[1];
      type QueueMessage = Parameters<Agent['queueMessage']>[1];
      type SendSignal = Parameters<Agent['sendSignal']>[1];

      expectTypeOf<Stream['scopes']>().toEqualTypeOf<string[] | undefined>();
      expectTypeOf<Generate['scopes']>().toEqualTypeOf<string[] | undefined>();
      expectTypeOf<Network['scopes']>().toEqualTypeOf<string[] | undefined>();
      expectTypeOf<SendMessage['scopes']>().toEqualTypeOf<string[] | undefined>();
      expectTypeOf<QueueMessage['scopes']>().toEqualTypeOf<string[] | undefined>();
      expectTypeOf<SendSignal['scopes']>().toEqualTypeOf<string[] | undefined>();

      assertType<AgentConfig>({
        id: 'a',
        name: 'a',
        instructions: 'i',
        model: 'openai/gpt-4o',
        scopes: ['org:acme'],
      });
      assertType<AgentConfig>({
        id: 'a',
        name: 'a',
        instructions: 'i',
        model: 'openai/gpt-4o',
        scopes: ({ requestContext }) => [`org:${String(requestContext.get('org'))}`],
      });
    });

    it('keeps resourceId and threadId required when a signal starts a run', () => {
      type SendSignal = Parameters<Agent['sendSignal']>[1];
      // @ts-expect-error resourceId/threadId stay required without runId
      assertType<SendSignal>({ scopes: ['resource:u1', 'thread:t1'] });
      assertType<SendSignal>({ resourceId: 'u1', threadId: 't1', scopes: ['resource:u1', 'thread:t1'] });
    });
  });

  // zod v3 schemas have no `~standard.jsonSchema`, and zod v4's `z.infer` returns `unknown` for them
  describe('Issue #29574: zod v3 schemas in agent options', () => {
    const v3Schema = z3.object({ answer: z3.string() });
    const agent = new Agent({ id: 'a', name: 'a', instructions: 'i', model: 'openai/gpt-4o' });

    it('accepts a zod v3 schema in defaultOptions.structuredOutput', () => {
      assertType<AgentConfig<'a', {}, { answer: string }>>({
        id: 'a',
        name: 'a',
        instructions: 'i',
        model: 'openai/gpt-4o',
        defaultOptions: { structuredOutput: { schema: v3Schema } },
      });
    });

    it('types generateLegacy object output from a zod v3 schema', async () => {
      const result = await agent.generateLegacy('hi', { output: v3Schema });
      expectTypeOf(result.object).toEqualTypeOf<{ answer: string }>();
    });
  });

  describe('Issue #32853: plain chat history with a union role', () => {
    const agent = new Agent({ id: 'a', name: 'a', instructions: 'i', model: 'openai/gpt-4o' });

    it('accepts chat history with user and assistant roles', async () => {
      const history: { role: 'user' | 'assistant'; content: string }[] = [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
      ];
      await agent.generate(history);
      await agent.stream(history);
      for (const message of history) {
        TypeDetector.isMastraDBMessage(message);
      }
    });

    it('accepts chat history that can also include system messages', async () => {
      const history: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
        { role: 'system', content: 'Be concise' },
        { role: 'user', content: 'Hi' },
      ];
      await agent.generate(history);
      await agent.stream(history);
    });

    it('still rejects invalid roles and numeric content', async () => {
      // @ts-expect-error invalid role
      await agent.generate([{ role: 'invalid', content: 'Hi' }]);
      // @ts-expect-error plain message content must be a string
      await agent.generate([{ role: 'user', content: 123 }]);
    });
  });

  // Core compiles against a vendored copy of `ai` v7 types; users pass messages typed by their own `ai`
  describe('Issue #29575: AI SDK v7 UIMessage parts newer than the vendored copy', () => {
    const agent = new Agent({ id: 'a', name: 'a', instructions: 'i', model: 'openai/gpt-4o' });

    it('accepts UIMessage values with part types core does not know', async () => {
      const messages = [] as Array<
        Omit<AIV7Type.UIMessage, 'parts'> & { parts: Array<{ type: 'future-part'; payload: number }> }
      >;
      await agent.generate(messages);
    });

    it('still rejects malformed UIMessage literals', async () => {
      // @ts-expect-error text must be a string
      await agent.generate([{ id: '1', role: 'user', parts: [{ type: 'text', text: 123 }] }]);
      // @ts-expect-error unknown part types are only accepted from values typed elsewhere
      await agent.generate([{ id: '1', role: 'user', parts: [{ type: 'future-part', payload: 1 }] }]);
    });
  });
});
