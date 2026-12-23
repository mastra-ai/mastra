import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { describe, expect, it, vi } from 'vitest';
import { AISDKV5LanguageModel, prepareAzureStrictToolSchemas } from './model';

function createMockV2Model() {
  return {
    specificationVersion: 'v2',
    provider: 'openai-compatible',
    modelId: 'test-model',
    defaultObjectGenerationMode: 'json',
    supportsStructuredOutputs: true,
    supportsImageUrls: true,
    supportedUrls: {},
    doGenerate: vi.fn().mockResolvedValue({
      text: 'ok',
      content: [],
      warnings: [],
      usage: { promptTokens: 1, completionTokens: 1 },
      finishReason: 'stop',
      request: {},
      response: { id: 'resp_1', modelId: 'test-model' },
    }),
    doStream: vi.fn().mockResolvedValue({
      stream: new ReadableStream({
        start(controller) {
          controller.close();
        },
      }),
      request: {},
      response: { id: 'resp_1', modelId: 'test-model' },
    }),
  } as unknown as LanguageModelV2;
}

describe('AISDKV5LanguageModel', () => {
  it.each(['doGenerate', 'doStream'] as const)(
    'strips strict from function tools before calling v2 %s',
    async method => {
      const model = createMockV2Model();
      const wrapped = new AISDKV5LanguageModel(model);

      await wrapped[method]({
        inputFormat: 'messages',
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        tools: [
          {
            type: 'function',
            name: 'strictTool',
            description: 'A strict tool',
            strict: true,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      } as any);

      const call = (model[method] as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.tools[0]).not.toHaveProperty('strict');
    },
  );

  it.each(['doGenerate', 'doStream'] as const)(
    'injects strictJsonSchema into openai providerOptions when a tool has strict: true via %s',
    async method => {
      const model = createMockV2Model();
      const wrapped = new AISDKV5LanguageModel(model);

      await wrapped[method]({
        inputFormat: 'messages',
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        tools: [
          {
            type: 'function',
            name: 'strictTool',
            description: 'A strict tool',
            strict: true,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      } as any);

      const call = (model[method] as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.providerOptions?.openai?.strictJsonSchema).toBe(true);
    },
  );

  it.each(['doGenerate', 'doStream'] as const)(
    'does not let a provider-defined tool veto strict inference via %s',
    async method => {
      const model = createMockV2Model();
      const wrapped = new AISDKV5LanguageModel(model);
      const providerTool = {
        type: 'provider-defined',
        id: 'openai.web_search',
        name: 'web_search',
        args: {},
      };

      await wrapped[method]({
        inputFormat: 'messages',
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        tools: [
          providerTool,
          {
            type: 'function',
            name: 'strictTool',
            description: 'A strict tool',
            strict: true,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      } as any);

      const call = (model[method] as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.tools[0]).toEqual(providerTool);
      expect(call.providerOptions?.openai?.strictJsonSchema).toBe(true);
    },
  );

  it.each(['doGenerate', 'doStream'] as const)(
    'does not inject strictJsonSchema when no tool has strict: true via %s',
    async method => {
      const model = createMockV2Model();
      const wrapped = new AISDKV5LanguageModel(model);

      await wrapped[method]({
        inputFormat: 'messages',
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        tools: [
          {
            type: 'function',
            name: 'normalTool',
            description: 'A normal tool',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      } as any);

      const call = (model[method] as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.providerOptions?.openai?.strictJsonSchema).toBeUndefined();
    },
  );

  it.each(['doGenerate', 'doStream'] as const)(
    'does not override explicit strictJsonSchema: false via %s',
    async method => {
      const model = createMockV2Model();
      const wrapped = new AISDKV5LanguageModel(model);

      await wrapped[method]({
        inputFormat: 'messages',
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        providerOptions: {
          openai: { strictJsonSchema: false },
        },
        tools: [
          {
            type: 'function',
            name: 'strictTool',
            description: 'A strict tool',
            strict: true,
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      } as any);

      const call = (model[method] as ReturnType<typeof vi.fn>).mock.calls[0][0];
      // User explicitly set strictJsonSchema to false, should not override
      expect(call.providerOptions?.openai?.strictJsonSchema).toBe(false);
    },
  );

  // Strict mode cannot express these schemas: preparing them would drop the record's keys or
  // throw, so they are sent unchanged (#28593).
  it.each([
    [
      'a free-form record',
      { type: 'object', properties: { labels: { type: 'object', additionalProperties: { type: 'string' } } } },
    ],
    [
      'conflicting allOf branches',
      {
        allOf: [
          { type: 'object', properties: { id: { type: 'string' } } },
          { type: 'object', properties: { id: { type: 'number' } } },
        ],
      },
    ],
  ])('sends a strict Azure tool with %s unchanged', (_name, inputSchema) => {
    const tool = { type: 'function' as const, name: 'tool', inputSchema: inputSchema as any };

    const prepared = prepareAzureStrictToolSchemas({
      prompt: [],
      providerOptions: { openai: { strictJsonSchema: true } },
      tools: [tool],
    });

    expect(prepared.tools?.[0]).toEqual(tool);
  });

  describe('native OpenAI strict requests', () => {
    const openaiModel = () => Object.assign(createMockV2Model(), { provider: 'openai.responses' });
    const optionalSchema = {
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'number' } },
      required: ['query'],
    };
    const strictReadySchema = {
      type: 'object',
      properties: { id: { type: 'string', minLength: 3 } },
      required: ['id'],
      additionalProperties: false,
    };

    it.each(['doGenerate', 'doStream'] as const)(
      'keeps optional fields on non-strict and unmarked siblings of a strict tool via %s',
      async method => {
        for (const sibling of [{ strict: false }, {}]) {
          const model = openaiModel();
          await new AISDKV5LanguageModel(model)[method]({
            prompt: [],
            tools: [
              { type: 'function', name: 'search', ...sibling, inputSchema: optionalSchema },
              { type: 'function', name: 'lookup', strict: true, inputSchema: strictReadySchema },
            ],
          } as any);

          const call = (model[method] as ReturnType<typeof vi.fn>).mock.calls[0][0];
          expect(call.tools[0].inputSchema).toEqual(optionalSchema);
          expect(call.tools[1].inputSchema).toEqual(strictReadySchema);
          expect(call.providerOptions?.openai?.strictJsonSchema).toBeUndefined();
        }
      },
    );

    it('prepares a tool sent with strict: false when strict structured output makes the request strict', async () => {
      const model = openaiModel();
      await new AISDKV5LanguageModel(model).doGenerate({
        prompt: [],
        providerOptions: { openai: { strictJsonSchema: true } },
        tools: [{ type: 'function', name: 'search', strict: false, inputSchema: optionalSchema }],
      } as any);

      const call = (model.doGenerate as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.tools[0].inputSchema.required).toEqual(['query', 'limit']);
    });

    it('sends a tool with strict: false as written when the request is not strict', async () => {
      const model = openaiModel();
      await new AISDKV5LanguageModel(model).doGenerate({
        prompt: [],
        tools: [{ type: 'function', name: 'search', strict: false, inputSchema: optionalSchema }],
      } as any);

      const call = (model.doGenerate as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(call.tools[0].inputSchema).toEqual(optionalSchema);
    });

    // A tool sent without strict keeps its open map, so a strict request must close it like the strict layer does.
    it.each(['openai.responses', 'azure.responses'])(
      'sends a record field of a strict: false tool as key/value entries in an explicitly strict %s request',
      async provider => {
        const model = Object.assign(createMockV2Model(), { provider, modelId: 'gpt-5.4-mini' });
        const recordSchema = {
          type: 'object',
          properties: {
            tags: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: { type: 'string' } },
            note: { type: 'string' },
          },
          required: ['tags'],
          additionalProperties: false,
        };
        await new AISDKV5LanguageModel(model).doGenerate({
          prompt: [],
          providerOptions: { openai: { strictJsonSchema: true } },
          tools: [
            { type: 'function', name: 'label', strict: false, inputSchema: recordSchema },
            { type: 'function', name: 'lookup', strict: true, inputSchema: strictReadySchema },
          ],
        } as any);

        const call = (model.doGenerate as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(call.providerOptions.openai.strictJsonSchema).toBe(true);
        const sent = call.tools[0].inputSchema;
        expect(sent.required).toEqual(['tags', 'note']);
        // Strict mode cannot express a map; closing it would leave the model no key to send.
        expect(sent.properties.tags).toEqual({
          type: 'array',
          items: {
            type: 'object',
            properties: { key: { type: 'string' }, value: { type: 'string' } },
            required: ['key', 'value'],
            additionalProperties: false,
          },
        });
        expect(sent.properties.note).toEqual({ type: ['string', 'null'] });
      },
    );

    describe('root map tools in a strict request', () => {
      const rootMapTool = {
        type: 'function',
        name: 'set_flags',
        strict: false,
        inputSchema: { type: 'object', propertyNames: { type: 'string' }, additionalProperties: { type: 'string' } },
      };
      const lookupTool = { type: 'function', name: 'lookup', strict: true, inputSchema: strictReadySchema };
      const wrapped = JSON.stringify({ entries: [{ key: 'color', value: 'red' }] });
      const calls = [
        { type: 'tool-call', toolCallId: 'c1', toolName: 'set_flags', input: wrapped },
        { type: 'tool-call', toolCallId: 'c2', toolName: 'lookup', input: JSON.stringify({ entries: [] }) },
      ];
      const modelReturning = (parts = calls) => {
        const model = Object.assign(createMockV2Model(), { provider: 'openai.responses', modelId: 'gpt-5.4-mini' });
        model.doGenerate.mockResolvedValue({
          content: parts,
          warnings: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: 'tool-calls',
          request: {},
          response: { id: 'resp_1', modelId: 'gpt-5.4-mini' },
        });
        model.doStream.mockResolvedValue({
          stream: new ReadableStream({
            start(controller) {
              for (const call of parts) controller.enqueue(call);
              controller.close();
            },
          }),
          request: {},
          response: { id: 'resp_1', modelId: 'gpt-5.4-mini' },
        });
        return model;
      };
      const readCalls = async (result: any) => {
        const parts: any[] = [];
        const reader = result.stream.getReader();
        for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
        return parts.filter(part => part.type === 'tool-call');
      };

      it.each(['doGenerate', 'doStream'] as const)('decodes only rewritten nested maps in %s', async method => {
        const schema = {
          type: 'object',
          properties: { tags: { type: 'array', items: { $ref: '#/$defs/map' } }, label: { $ref: '#/$defs/map' } },
          $defs: { map: rootMapTool.inputSchema },
        };
        const tool = { ...rootMapTool, inputSchema: schema };
        const entries = [{ key: 'color', value: 'red' }];
        for (const provider of ['openai.responses', 'azure.responses']) {
          for (const input of [
            { tags: [entries], label: null },
            { tags: [[...entries, ...entries]], label: null },
            { tags: [[{ key: 'x' }]], label: null },
          ]) {
            const call = { ...calls[0]!, input: JSON.stringify(input) };
            const model = Object.assign(modelReturning([call]), { provider });
            const [part] = await readCalls(
              await new AISDKV5LanguageModel(model)[method]({
                prompt: [],
                providerOptions: { openai: { strictJsonSchema: true } },
                tools: [tool, lookupTool],
              } as any),
            );
            if (input.tags[0] === entries)
              expect(JSON.parse(part.input)).toEqual({ tags: [{ color: 'red' }], label: null });
            else {
              expect(part.input).toBe(call.input);
              expect(part.providerMetadata.mastra.toolInputIssue.type).toBe(
                input.tags[0]!.length === 2 ? 'repeatedMapKey' : 'invalidMapEntry',
              );
            }
          }
        }
      });

      it.each(['doGenerate', 'doStream'] as const)(
        'rebuilds the map in %s calls of a tool whose whole input it sent as { entries }, and leaves other calls alone',
        async method => {
          const model = modelReturning();
          const result = await new AISDKV5LanguageModel(model)[method]({
            prompt: [],
            providerOptions: { openai: { strictJsonSchema: true } },
            tools: [rootMapTool, lookupTool],
          } as any);

          const sent = (model[method] as ReturnType<typeof vi.fn>).mock.calls[0][0].tools[0].inputSchema;
          expect(sent).toMatchObject({ type: 'object', required: ['entries'], additionalProperties: false });
          expect(JSON.stringify(sent)).not.toContain('x-root-map');
          const [setFlags, lookup] = await readCalls(result);
          expect(JSON.parse(setFlags.input)).toEqual({ color: 'red' });
          expect(JSON.parse(lookup.input)).toEqual({ entries: [] });
        },
      );

      it.each([
        [
          'a repeated key',
          {
            entries: [
              { key: 'color', value: 'red' },
              { key: 'color', value: 'blue' },
            ],
          },
          { type: 'repeatedMapKey', key: 'color' },
        ],
        ['an entry that is not { key, value }', { entries: [{ key: 'color' }] }, { type: 'invalidMapEntry' }],
      ])('marks a call with %s, keeping its input and provider metadata', async (_, input, issue) => {
        const model = Object.assign(createMockV2Model(), { provider: 'openai.responses', modelId: 'gpt-5.4-mini' });
        const sentInput = JSON.stringify(input);
        model.doGenerate.mockResolvedValue({
          content: [
            {
              type: 'tool-call',
              toolCallId: 'c1',
              toolName: 'set_flags',
              input: sentInput,
              providerMetadata: { openai: { itemId: 'fc_1' }, mastra: { kept: true } },
            },
          ],
          warnings: [],
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          finishReason: 'tool-calls',
          request: {},
          response: { id: 'resp_1', modelId: 'gpt-5.4-mini' },
        });
        const result = await new AISDKV5LanguageModel(model).doGenerate({
          prompt: [],
          providerOptions: { openai: { strictJsonSchema: true } },
          tools: [rootMapTool, lookupTool],
        } as any);

        const [setFlags] = await readCalls(result);
        expect(setFlags.input).toBe(sentInput);
        expect(setFlags.providerMetadata).toEqual({
          openai: { itemId: 'fc_1' },
          mastra: { kept: true, toolInputIssue: issue },
        });
      });

      it('leaves the calls alone when the request is not strict, since the map is sent as written', async () => {
        const model = modelReturning();
        const result = await new AISDKV5LanguageModel(model).doStream({ prompt: [], tools: [rootMapTool] } as any);
        const sent = (model.doStream as ReturnType<typeof vi.fn>).mock.calls[0][0].tools[0].inputSchema;
        expect(sent).toEqual(rootMapTool.inputSchema);
        const [setFlags] = await readCalls(result);
        expect(setFlags.input).toBe(wrapped);
      });
    });

    describe('strict limits on Chat Completions', () => {
      const chatModel = () => Object.assign(createMockV2Model(), { provider: 'openai.chat' });
      const enumTool = (values: number) => ({
        type: 'function',
        name: 'pick',
        strict: false,
        inputSchema: {
          type: 'object',
          properties: { v: { type: 'string', enum: Array.from({ length: values }, (_, i) => `v${i}`) } },
          required: ['v'],
        },
      });
      const strictCall = (values: number) => ({
        prompt: [],
        providerOptions: { openai: { strictJsonSchema: true } },
        tools: [enumTool(values)],
      });

      it.each(['doGenerate', 'doStream'] as const)(
        'throws from %s and never calls the model when a tool has more than 1000 enum values',
        async method => {
          const model = chatModel();
          await expect(new AISDKV5LanguageModel(model)[method](strictCall(1001) as any)).rejects.toThrow(
            /at most 1000 enum values/,
          );
          expect(model.doGenerate).not.toHaveBeenCalled();
          expect(model.doStream).not.toHaveBeenCalled();
        },
      );

      it('sends a tool with exactly 1000 enum values', async () => {
        const model = chatModel();
        await new AISDKV5LanguageModel(model).doGenerate(strictCall(1000) as any);
        const call = (model.doGenerate as ReturnType<typeof vi.fn>).mock.calls[0][0];
        expect(call.tools[0].inputSchema.properties.v.enum).toHaveLength(1000);
      });
    });
  });

  describe('supportsStructuredOutputs', () => {
    it('exposes the wrapped model capability', () => {
      const wrapped = new AISDKV5LanguageModel(Object.assign(createMockV2Model(), { supportsStructuredOutputs: true }));
      expect(wrapped.supportsStructuredOutputs).toBe(true);
    });

    it('leaves the capability undefined when the wrapped model does not declare it', () => {
      const model = createMockV2Model() as unknown as Record<string, unknown>;
      delete model.supportsStructuredOutputs;
      const wrapped = new AISDKV5LanguageModel(model as any);
      expect(wrapped.supportsStructuredOutputs).toBeUndefined();
    });
  });

  describe('serializeForSpan', () => {
    it('returns only identity fields', () => {
      const model = createMockV2Model();
      const wrapped = new AISDKV5LanguageModel(
        Object.assign(model, { gatewayId: 'mastra' }) as LanguageModelV2 & { gatewayId?: string },
      );

      expect(wrapped.serializeForSpan()).toEqual({
        specificationVersion: 'v2',
        modelId: 'test-model',
        provider: 'openai-compatible',
        gatewayId: 'mastra',
      });
    });

    it('does not expose the wrapped provider SDK client', () => {
      const model = createMockV2Model();
      const wrapped = new AISDKV5LanguageModel(model);

      const serialized = JSON.stringify(wrapped.serializeForSpan());

      // supportedUrls (regex map / PromiseLike) and doGenerate/doStream
      // closures from the wrapped model should not appear.
      expect(serialized).not.toContain('supportedUrls');
      expect(serialized).not.toContain('doGenerate');
      expect(serialized).not.toContain('doStream');
    });
  });
});
