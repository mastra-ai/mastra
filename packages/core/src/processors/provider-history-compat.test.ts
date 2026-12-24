import type { LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import { APICallError } from '@internal/ai-sdk-v5';
import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it } from 'vitest';
import { Agent } from '../agent';
import { MessageList } from '../agent/message-list';
import type { MastraDBMessage } from '../agent/message-list';
import {
  anthropicStripEmptySignedReasoningContent,
  anthropicToolIdFormat,
  anthropicStripForeignReasoningContent,
  azureSystemReminderTransform,
  cerebrasStripReasoningContent,
  chatCompletionsSingleSystemMessage,
  ensureUserFirstTurn,
  isMaybeAnthropic,
  isMaybeAnthropicWithoutAssistantPrefill,
  isMaybeAzure,
  isMaybeCerebras,
  isMaybeGoogleWithoutTrailingModelTurn,
  isMaybeRequiringUserFirstTurn,
  ProviderHistoryCompat,
  stripForeignProviderExecutedTools,
  toolCallEmptyInput,
} from './provider-history-compat';
import type { CompatRule } from './provider-history-compat';
import { ProcessorRunner } from './runner';
import type { ProcessAPIErrorArgs, ProcessLLMRequestArgs } from './index';

function createUserMessage(content: string) {
  return {
    id: `msg-${Math.random()}`,
    role: 'user' as const,
    content: {
      format: 2 as const,
      parts: [{ type: 'text' as const, text: content }],
    },
    createdAt: new Date(),
  };
}

function createAssistantMessageWithToolCall(toolCallId: string, toolName: string, args: Record<string, unknown> = {}) {
  return {
    id: `msg-${Math.random()}`,
    role: 'assistant' as const,
    content: {
      format: 2 as const,
      parts: [
        {
          type: 'tool-invocation' as const,
          toolInvocation: {
            toolCallId,
            toolName,
            args,
            state: 'result' as const,
            result: 'ok',
          },
        },
      ],
    },
    createdAt: new Date(),
  };
}

function createToolIdError() {
  return new APICallError({
    message: "Invalid request: messages.1.content.0.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'",
    url: 'https://api.anthropic.com/v1/messages',
    requestBodyValues: {},
    statusCode: 400,
    responseBody: JSON.stringify({
      error: {
        message: "messages.1.content.0.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'",
      },
    }),
    isRetryable: false,
  });
}

function createToolIdErrorInBodyOnly() {
  return new APICallError({
    message: 'Bad request',
    url: 'https://api.anthropic.com/v1/messages',
    requestBodyValues: {},
    statusCode: 400,
    responseBody: JSON.stringify({
      error: {
        message: "messages.3.content.0.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'",
      },
    }),
    isRetryable: false,
  });
}

function createRateLimitError() {
  return new APICallError({
    message: 'Rate limit exceeded',
    url: 'https://api.anthropic.com/v1/messages',
    requestBodyValues: {},
    statusCode: 429,
    responseBody: JSON.stringify({ error: { message: 'Rate limit exceeded' } }),
    isRetryable: true,
  });
}

function makeArgs(overrides: Partial<ProcessAPIErrorArgs> = {}): ProcessAPIErrorArgs {
  const messageList = new MessageList({ threadId: 'test-thread' });
  messageList.add([createUserMessage('hello')], 'input');
  messageList.add([createAssistantMessageWithToolCall('call:abc.123', 'searchTool', { query: 'test' })], 'response');
  messageList.add([createUserMessage('thanks')], 'input');

  return {
    error: createToolIdError(),
    messages: messageList.get.all.db(),
    messageList,
    stepNumber: 0,
    steps: [],
    state: {},
    retryCount: 0,
    abort: (() => {
      throw new Error('abort');
    }) as any,
    ...overrides,
  };
}

describe('ProviderHistoryCompat', () => {
  it('has correct id and name', () => {
    const handler = new ProviderHistoryCompat();
    expect(handler.id).toBe('provider-history-compat');
    expect(handler.name).toBe('Provider History Compat');
  });

  it('should return { retry: true } for tool ID validation errors', async () => {
    const handler = new ProviderHistoryCompat();
    const args = makeArgs();

    const result = await handler.processAPIError(args);

    expect(result).toEqual({ retry: true });
  });

  it('should sanitize invalid tool-call IDs in tool-invocation parts', async () => {
    const handler = new ProviderHistoryCompat();
    const args = makeArgs();

    await handler.processAPIError(args);

    const messages = args.messageList.get.all.db();
    const assistantMsg = messages.find(m => m.role === 'assistant');
    const toolPart = assistantMsg!.content.parts.find(p => p.type === 'tool-invocation');
    expect(toolPart!.type).toBe('tool-invocation');
    if (toolPart!.type === 'tool-invocation') {
      expect(toolPart!.toolInvocation.toolCallId).toBe('call_abc_123');
      expect(toolPart!.toolInvocation.toolCallId).toMatch(/^[a-zA-Z0-9_-]+$/);
    }
  });

  it('should not modify tool-call IDs that are already valid', async () => {
    const handler = new ProviderHistoryCompat();
    const messageList = new MessageList({ threadId: 'test-thread' });
    messageList.add([createUserMessage('hello')], 'input');
    messageList.add([createAssistantMessageWithToolCall('toolu_01ABC-def_123', 'searchTool')], 'response');

    const args = makeArgs({ messageList, messages: messageList.get.all.db() });

    const result = await handler.processAPIError(args);

    // No invalid IDs found, so no rewrite needed — returns void
    expect(result).toBeUndefined();
  });

  it('should return undefined for non-tool-ID errors', async () => {
    const handler = new ProviderHistoryCompat();
    const args = makeArgs({ error: createRateLimitError() });

    const result = await handler.processAPIError(args);

    expect(result).toBeUndefined();
  });

  it('should return undefined for plain Error objects', async () => {
    const handler = new ProviderHistoryCompat();
    const args = makeArgs({ error: new Error('Something else went wrong') });

    const result = await handler.processAPIError(args);

    expect(result).toBeUndefined();
  });

  it('should return undefined once two repair passes have been spent (retryCount >= 2)', async () => {
    const handler = new ProviderHistoryCompat();
    const args = makeArgs({ retryCount: 2 });

    const result = await handler.processAPIError(args);

    expect(result).toBeUndefined();
  });

  it('should handle error string only present in responseBody', async () => {
    const handler = new ProviderHistoryCompat();
    const args = makeArgs({ error: createToolIdErrorInBodyOnly() });

    const result = await handler.processAPIError(args);

    expect(result).toEqual({ retry: true });
  });

  it('runs custom reactive compat rules for matching API errors', async () => {
    const customRule: CompatRule = {
      name: 'custom-history-fix',
      errorPatterns: [/custom provider rejected history/i],
      fix(messages) {
        const assistant = messages.find(message => message.role === 'assistant');
        if (!assistant) return false;
        assistant.content.parts = [{ type: 'text', text: 'custom fixed' }];
        return true;
      },
    };
    const handler = new ProviderHistoryCompat({ additionalRules: [customRule] });
    const args = makeArgs({ error: new Error('custom provider rejected history') });

    const result = await handler.processAPIError(args);

    expect(result).toEqual({ retry: true });
    const assistant = args.messageList.get.all.db().find(message => message.role === 'assistant');
    expect(assistant?.content.parts).toEqual([{ type: 'text', text: 'custom fixed' }]);
  });

  it('should sanitize multiple invalid IDs consistently', async () => {
    const handler = new ProviderHistoryCompat();
    const messageList = new MessageList({ threadId: 'test-thread' });
    messageList.add([createUserMessage('hello')], 'input');
    messageList.add([createAssistantMessageWithToolCall('call:abc.1', 'tool1')], 'response');
    messageList.add([createUserMessage('more')], 'input');
    messageList.add([createAssistantMessageWithToolCall('call:xyz.2', 'tool2')], 'response');

    const args = makeArgs({
      messageList,
      messages: messageList.get.all.db(),
    });

    await handler.processAPIError(args);

    const messages = messageList.get.all.db();
    const assistantMsgs = messages.filter(m => m.role === 'assistant');

    for (const msg of assistantMsgs) {
      for (const part of msg.content.parts) {
        if (part.type === 'tool-invocation') {
          expect(part.toolInvocation.toolCallId).toMatch(/^[a-zA-Z0-9_-]+$/);
        }
      }
    }

    // Verify specific rewrites
    const ids = assistantMsgs.flatMap(m =>
      m.content.parts
        .filter(p => p.type === 'tool-invocation')
        .map(p => (p.type === 'tool-invocation' ? p.toolInvocation.toolCallId : '')),
    );
    expect(ids).toEqual(['call_abc_1', 'call_xyz_2']);
  });

  it('should sanitize IDs in legacy toolInvocations array', async () => {
    const handler = new ProviderHistoryCompat();
    const messageList = new MessageList({ threadId: 'test-thread' });
    messageList.add([createUserMessage('hello')], 'input');

    // Create a message with legacy toolInvocations
    const msgWithLegacy = {
      id: `msg-legacy`,
      role: 'assistant' as const,
      content: {
        format: 2 as const,
        parts: [] as any[],
        toolInvocations: [
          {
            toolCallId: 'call:legacy.id',
            toolName: 'myTool',
            args: {},
            state: 'result' as const,
            result: 'ok',
          },
        ],
      },
      createdAt: new Date(),
    };
    messageList.add([msgWithLegacy], 'response');

    const args = makeArgs({
      messageList,
      messages: messageList.get.all.db(),
    });

    await handler.processAPIError(args);

    const messages = messageList.get.all.db();
    const assistantMsg = messages.find(m => m.role === 'assistant' && m.content.toolInvocations?.length);
    expect(assistantMsg!.content.toolInvocations![0]!.toolCallId).toBe('call_legacy_id');
  });

  it('should not modify messages when there are no invalid IDs', async () => {
    const handler = new ProviderHistoryCompat();
    const messageList = new MessageList({ threadId: 'test-thread' });
    messageList.add([createUserMessage('hello')], 'input');
    messageList.add([createAssistantMessageWithToolCall('valid-id_123', 'tool1')], 'response');

    const args = makeArgs({
      messageList,
      messages: messageList.get.all.db(),
    });

    const messagesBefore = JSON.stringify(messageList.get.all.db());

    const result = await handler.processAPIError(args);

    expect(result).toBeUndefined();
    expect(JSON.stringify(messageList.get.all.db())).toBe(messagesBefore);
  });
});

// ---------------------------------------------------------------------------
// isMaybeAnthropic / isMaybeCerebras
// ---------------------------------------------------------------------------

describe('isMaybeAnthropic', () => {
  it('matches provider-shaped anthropic models and gateway-prefixed strings', () => {
    expect(isMaybeAnthropic('anthropic/claude-haiku-4-5-20251001')).toBe(true);
    expect(isMaybeAnthropic('anthropic:claude-haiku-4-5-20251001')).toBe(true);
    expect(isMaybeAnthropic({ provider: 'anthropic.messages', modelId: 'claude-haiku-4-5-20251001' })).toBe(true);
    expect(
      isMaybeAnthropic({ provider: 'openai-compatible.chat', modelId: 'anthropic/claude-haiku-4-5-20251001' }),
    ).toBe(true);
    expect(isMaybeAnthropic({ provider: 'openai.chat', modelId: 'gpt-4o' })).toBe(false);
    expect(isMaybeAnthropic('anthropic-foo')).toBe(false);
  });
});

describe('isMaybeAnthropicWithoutAssistantPrefill', () => {
  it('matches Claude 4.6 and later Anthropic models', () => {
    expect(isMaybeAnthropicWithoutAssistantPrefill('anthropic/claude-opus-4-6')).toBe(true);
    expect(isMaybeAnthropicWithoutAssistantPrefill('anthropic/claude-opus-5')).toBe(true);
    expect(
      isMaybeAnthropicWithoutAssistantPrefill({ provider: 'anthropic.messages', modelId: 'claude-sonnet-4.6' }),
    ).toBe(true);
    expect(
      isMaybeAnthropicWithoutAssistantPrefill({
        provider: 'openai-compatible.chat',
        modelId: 'anthropic/claude-opus-5',
      }),
    ).toBe(true);
  });

  it('does not match older Claude models or non-Anthropic models', () => {
    expect(isMaybeAnthropicWithoutAssistantPrefill('anthropic/claude-haiku-4-5-20251001')).toBe(false);
    expect(
      isMaybeAnthropicWithoutAssistantPrefill({ provider: 'anthropic.messages', modelId: 'claude-sonnet-4.5' }),
    ).toBe(false);
    expect(isMaybeAnthropicWithoutAssistantPrefill('openai/gpt-5')).toBe(false);
  });

  it('uses a conservative result for unresolved Anthropic model versions and fallback arrays', () => {
    expect(isMaybeAnthropicWithoutAssistantPrefill({ provider: 'anthropic.messages' })).toBe(true);
    expect(isMaybeAnthropicWithoutAssistantPrefill(() => 'anthropic/claude-opus-5')).toBe(true);
    expect(
      isMaybeAnthropicWithoutAssistantPrefill([
        { model: 'anthropic/claude-haiku-4-5-20251001' },
        { model: 'anthropic/claude-opus-5' },
      ]),
    ).toBe(true);
  });
});

describe('isMaybeGoogleWithoutTrailingModelTurn', () => {
  it('matches Gemini 3 and later Google, Vertex, and gateway-routed models', () => {
    expect(
      isMaybeGoogleWithoutTrailingModelTurn({ provider: 'google.generative-ai', modelId: 'gemini-3.5-flash-lite' }),
    ).toBe(true);
    expect(
      isMaybeGoogleWithoutTrailingModelTurn({ provider: 'vertex-ai.google-ai', modelId: 'gemini-3.1-pro-preview' }),
    ).toBe(true);
    expect(isMaybeGoogleWithoutTrailingModelTurn('google/gemini-3-pro-preview')).toBe(true);
    expect(
      isMaybeGoogleWithoutTrailingModelTurn({ provider: 'openrouter.chat', modelId: 'google/gemini-3.5-flash-lite' }),
    ).toBe(true);
  });

  it('does not match Gemini 2.x, which accepts a trailing model turn', () => {
    expect(
      isMaybeGoogleWithoutTrailingModelTurn({ provider: 'google.generative-ai', modelId: 'gemini-2.5-flash' }),
    ).toBe(false);
    expect(isMaybeGoogleWithoutTrailingModelTurn('google/gemini-2.0-flash')).toBe(false);
  });

  it('does not match non-Google models, including Google models behind another provider', () => {
    expect(isMaybeGoogleWithoutTrailingModelTurn({ provider: 'openai.chat', modelId: 'gpt-5' })).toBe(false);
    expect(isMaybeGoogleWithoutTrailingModelTurn({ provider: 'anthropic.messages', modelId: 'claude-opus-5' })).toBe(
      false,
    );
    expect(
      isMaybeGoogleWithoutTrailingModelTurn({ provider: 'openai.chat', modelId: 'google/gemini-3.5-flash-lite' }),
    ).toBe(false);
  });

  it('uses a conservative result for unresolved Google model versions and fallback arrays', () => {
    expect(isMaybeGoogleWithoutTrailingModelTurn({ provider: 'google.generative-ai' })).toBe(true);
    expect(
      isMaybeGoogleWithoutTrailingModelTurn({ provider: 'google.generative-ai', modelId: 'gemini-next-flash' }),
    ).toBe(true);
    expect(isMaybeGoogleWithoutTrailingModelTurn(() => 'google/gemini-3.5-flash-lite')).toBe(true);
    expect(
      isMaybeGoogleWithoutTrailingModelTurn([
        { model: 'google/gemini-2.5-flash' },
        { model: 'google/gemini-3.5-flash-lite' },
      ]),
    ).toBe(true);
    expect(isMaybeGoogleWithoutTrailingModelTurn([{ model: 'google/gemini-2.5-flash' }])).toBe(false);
  });
});

describe('isMaybeAzure', () => {
  it('matches Azure provider and gateway model forms', () => {
    expect(isMaybeAzure('azure/gpt-4o')).toBe(true);
    expect(isMaybeAzure('azure-openai/gpt-4o')).toBe(true);
    expect(isMaybeAzure('AZURE-OPENAI:gpt-4o')).toBe(true);
    expect(isMaybeAzure({ provider: 'azure.responses', modelId: 'gpt-4o' })).toBe(true);
    expect(isMaybeAzure({ provider: 'azure-openai.chat', modelId: 'gpt-4o' })).toBe(true);
    expect(isMaybeAzure({ provider: 'openai-compatible.chat', modelId: 'azure-openai/gpt-4o' })).toBe(true);
  });

  it('handles fallback arrays and rejects unrelated or unresolved models', () => {
    expect(isMaybeAzure([{ model: 'openai/gpt-4o' }, { model: 'azure/gpt-4o' }])).toBe(true);
    expect(isMaybeAzure('openai/gpt-4o')).toBe(false);
    expect(isMaybeAzure('azureish/gpt-4o')).toBe(false);
    expect(isMaybeAzure({ provider: 'azure-foo', modelId: 'gpt-4o' })).toBe(false);
    expect(isMaybeAzure(() => 'azure/gpt-4o')).toBe(false);
    expect(isMaybeAzure(undefined)).toBe(false);
  });
});

describe('isMaybeRequiringUserFirstTurn', () => {
  it('matches Bedrock and Google/Vertex provider and gateway forms', () => {
    expect(isMaybeRequiringUserFirstTurn({ provider: 'amazon-bedrock', modelId: 'amazon.nova-lite-v1:0' })).toBe(true);
    expect(isMaybeRequiringUserFirstTurn({ provider: 'gateway', modelId: 'amazon/nova-lite' })).toBe(true);
    expect(isMaybeRequiringUserFirstTurn('amazon-bedrock/anthropic.claude-sonnet-4-5')).toBe(true);
    expect(isMaybeRequiringUserFirstTurn({ provider: 'google.generative-ai', modelId: 'gemini-2.5-flash' })).toBe(true);
    expect(isMaybeRequiringUserFirstTurn({ provider: 'google.vertex.chat', modelId: 'gemini-2.5-flash' })).toBe(true);
    expect(isMaybeRequiringUserFirstTurn({ provider: 'openrouter', modelId: 'google/gemini-2.5-flash' })).toBe(true);
  });

  it('rejects providers that accept a leading assistant turn', () => {
    expect(isMaybeRequiringUserFirstTurn({ provider: 'openai.responses', modelId: 'gpt-4o-mini' })).toBe(false);
    expect(isMaybeRequiringUserFirstTurn({ provider: 'anthropic.messages', modelId: 'claude-haiku-4-5' })).toBe(false);
    expect(isMaybeRequiringUserFirstTurn({ provider: 'groq.chat', modelId: 'openai/gpt-oss-20b' })).toBe(false);
    expect(isMaybeRequiringUserFirstTurn({ provider: 'mistral.chat', modelId: 'mistral-small-latest' })).toBe(false);
    expect(isMaybeRequiringUserFirstTurn(undefined)).toBe(false);
  });
});

describe('chatCompletionsSingleSystemMessage', () => {
  const user = { role: 'user', content: [{ type: 'text', text: 'hi' }] } as const;
  const prompt: LanguageModelV2Prompt = [
    { role: 'system', content: 'AGENT_RULE' },
    { role: 'system', content: '' },
    { role: 'system', content: 'PROCESSOR_RULE', providerOptions: { openaiCompatible: { cache: true } } },
    user,
    { role: 'system', content: 'MID_CONVERSATION' },
  ];

  it("merges the leading system messages, keeping the last one's providerOptions", () => {
    expect(chatCompletionsSingleSystemMessage.applyToPrompt!({ prompt, model: { provider: 'vllm.chat' } })).toEqual([
      {
        role: 'system',
        content: 'AGENT_RULE\n\nPROCESSOR_RULE',
        providerOptions: { openaiCompatible: { cache: true } },
      },
      user,
      { role: 'system', content: 'MID_CONVERSATION' },
    ]);
  });

  it('keys on the resolved API provider id over the model provider', () => {
    // A router model reports its gateway provider (`groq`); the resolved id is `groq.chat`.
    expect(
      chatCompletionsSingleSystemMessage.applyToPrompt!({
        prompt,
        model: { provider: 'groq' },
        apiProviderId: 'groq.chat',
      }),
    ).toHaveLength(3);
    expect(
      chatCompletionsSingleSystemMessage.applyToPrompt!({
        prompt,
        model: { provider: 'openai' },
        apiProviderId: 'openai.responses',
      }),
    ).toBeUndefined();
  });

  it.each(['openai.responses', 'anthropic.messages', 'google.generative-ai', 'amazon-bedrock'])(
    'leaves %s prompts unchanged',
    provider => {
      expect(chatCompletionsSingleSystemMessage.applyToPrompt!({ prompt, model: { provider } })).toBeUndefined();
    },
  );

  it('leaves the prompt unchanged when an earlier system message has its own providerOptions', () => {
    const cached: LanguageModelV2Prompt = [
      { role: 'system', content: 'A', providerOptions: { openaiCompatible: { cache: true } } },
      { role: 'system', content: 'B' },
      user,
    ];
    expect(
      chatCompletionsSingleSystemMessage.applyToPrompt!({ prompt: cached, model: { provider: 'vllm.chat' } }),
    ).toBeUndefined();
  });
});

describe('toolCallEmptyInput', () => {
  const call = (input: unknown, toolCallId = 'c1') => ({
    type: 'tool-call',
    toolCallId,
    toolName: 'team_status',
    input,
  });
  const result = {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'team_status',
        output: { type: 'error-text', value: 'received invalid arguments' },
      },
    ],
  };
  const promptWith = (input: unknown) =>
    [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      { role: 'assistant', content: [call(input)] },
      result,
    ] as unknown as LanguageModelV2Prompt;

  it.each([undefined, null])('sends a call with input %j as {}, keeping its paired result', input => {
    const next = toolCallEmptyInput.applyToPrompt!({ prompt: promptWith(input), model: { provider: 'vllm.chat' } });
    expect(next).toEqual(promptWith({}));
  });

  it('applies to every provider', () => {
    for (const provider of ['anthropic.messages', 'openai.responses', 'google.generative-ai', 'amazon-bedrock']) {
      expect(toolCallEmptyInput.applyToPrompt!({ prompt: promptWith(undefined), model: { provider } })).toEqual(
        promptWith({}),
      );
    }
  });

  it('leaves real input, including an empty object and an empty string, unchanged', () => {
    for (const input of [{}, { note: 'hi' }, '']) {
      expect(toolCallEmptyInput.applyToPrompt!({ prompt: promptWith(input), model: {} })).toBeUndefined();
    }
  });

  it('skips an assistant message whose content is not an array', () => {
    const prompt = [{ role: 'assistant', content: 'plain text' }, ...promptWith(undefined)] as any;
    const result = toolCallEmptyInput.applyToPrompt!({ prompt, model: {} } as any) as any[];
    expect(result[0]).toEqual({ role: 'assistant', content: 'plain text' });
    expect(toolCallEmptyInput.applyToPrompt!({ prompt: [prompt[0]], model: {} } as any)).toBeUndefined();
  });

  it('does not mutate the original prompt', () => {
    const prompt = promptWith(undefined);
    toolCallEmptyInput.applyToPrompt!({ prompt, model: {} });
    expect((prompt[1] as any).content[0].input).toBeUndefined();
  });

  it('is part of the default ProviderHistoryCompat rule set', () => {
    const out = new ProviderHistoryCompat().processLLMRequest({
      prompt: promptWith(undefined),
      model: { provider: 'anthropic.messages' },
    } as any);
    expect(out).toEqual({ prompt: promptWith({}) });
  });
});

describe('ensureUserFirstTurn', () => {
  const bedrock = { provider: 'amazon-bedrock', modelId: 'amazon.nova-lite-v1:0' };
  const gemini = { provider: 'google.generative-ai', modelId: 'gemini-2.5-flash' };
  const openai = { provider: 'openai.responses', modelId: 'gpt-4o-mini' };
  const greeting: LanguageModelV2Prompt = [
    { role: 'system', content: 'Be terse.' },
    { role: 'assistant', content: [{ type: 'text', text: 'Hi! How can I help?' }] },
    { role: 'user', content: [{ type: 'text', text: 'What is 2+2?' }] },
  ];

  it.each([
    ['Bedrock', bedrock],
    ['Gemini', gemini],
  ])('inserts a user turn after system messages for %s', (_name, model) => {
    const result = ensureUserFirstTurn.applyToPrompt({ prompt: greeting, model });

    expect(result).toEqual([
      greeting[0],
      { role: 'user', content: [{ type: 'text', text: '.' }] },
      greeting[1],
      greeting[2],
    ]);
    expect(greeting).toHaveLength(3);
  });

  it('leaves the prompt alone for providers that accept a leading assistant turn', () => {
    expect(ensureUserFirstTurn.applyToPrompt({ prompt: greeting, model: openai })).toBeUndefined();
  });

  it('leaves user-first, system-only and empty prompts alone', () => {
    expect(ensureUserFirstTurn.applyToPrompt({ prompt: greeting.slice(2), model: bedrock })).toBeUndefined();
    expect(ensureUserFirstTurn.applyToPrompt({ prompt: greeting.slice(0, 1), model: bedrock })).toBeUndefined();
    expect(ensureUserFirstTurn.applyToPrompt({ prompt: [], model: bedrock })).toBeUndefined();
  });

  it('runs as a default ProviderHistoryCompat rule', () => {
    const handler = new ProviderHistoryCompat();

    expect(handler.processLLMRequest(makeRequestArgs(greeting, bedrock))).toEqual({
      prompt: [greeting[0], { role: 'user', content: [{ type: 'text', text: '.' }] }, greeting[1], greeting[2]],
    });
    expect(handler.processLLMRequest(makeRequestArgs(greeting, openai))).toBeUndefined();
  });
});

describe('isMaybeCerebras', () => {
  it('matches the gateway-prefixed model id string', () => {
    expect(isMaybeCerebras('cerebras/zai-glm-4.7')).toBe(true);
    expect(isMaybeCerebras('cerebras/llama3.1-8b')).toBe(true);
  });

  it('matches resolved language model objects with cerebras provider', () => {
    expect(isMaybeCerebras({ provider: 'cerebras.chat', modelId: 'zai-glm-4.7' })).toBe(true);
    expect(isMaybeCerebras({ provider: 'cerebras', modelId: 'whatever' })).toBe(true);
    expect(isMaybeCerebras({ provider: 'cerebras-chat', modelId: 'whatever' })).toBe(true);
  });

  it('does not match non-cerebras providers', () => {
    expect(isMaybeCerebras('openai/gpt-4o')).toBe(false);
    expect(isMaybeCerebras('anthropic/claude-opus-4-6')).toBe(false);
    expect(isMaybeCerebras({ provider: 'openai.chat', modelId: 'gpt-4o' })).toBe(false);
    expect(isMaybeCerebras({ provider: 'zai', modelId: 'glm-4.7' })).toBe(false);
    // Models prefixed `cerebras-` (e.g. an unrelated future model name) shouldn't match
    expect(isMaybeCerebras('cerebras-foo')).toBe(false);
  });

  it('matches object-shaped models with generic providers and cerebras-prefixed model IDs', () => {
    expect(isMaybeCerebras({ provider: 'openai-compatible.chat', modelId: 'cerebras/zai-glm-4.7' })).toBe(true);
    expect(isMaybeCerebras({ provider: 'openai-compatible.chat', modelId: 'cerebras:zai-glm-4.7' })).toBe(true);
  });

  it('handles arrays by matching any element', () => {
    expect(isMaybeCerebras([{ model: 'openai/gpt-4o' }, { model: 'cerebras/zai-glm-4.7' }])).toBe(true);
    expect(isMaybeCerebras([{ model: 'openai/gpt-4o' }, { model: 'anthropic/claude-3' }])).toBe(false);
  });

  it('returns false for unknown shapes (functions, null, undefined)', () => {
    expect(isMaybeCerebras(undefined)).toBe(false);
    expect(isMaybeCerebras(null)).toBe(false);
    expect(isMaybeCerebras(() => 'cerebras/foo')).toBe(false);
    expect(isMaybeCerebras({ provider: undefined, modelId: 'x' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// cerebrasStripReasoningContent rule + ProviderHistoryCompat.processLLMRequest
// ---------------------------------------------------------------------------

function promptWithReasoning(): LanguageModelV2Prompt {
  return [
    { role: 'system', content: 'sys' },
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'I should look this up' },
        { type: 'text', text: 'final answer' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
  ];
}

function makeRequestArgs(prompt: LanguageModelV2Prompt, model: unknown): ProcessLLMRequestArgs {
  return {
    prompt,
    model: model as any,
    stepNumber: 0,
    steps: [],
    state: {},
    retryCount: 0,
    abort: (() => {
      throw new Error('abort');
    }) as any,
  };
}

const mockLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  trackException: () => {},
} as any;

describe('stripForeignProviderExecutedTools', () => {
  const hostedToolPrompt = (provider: 'anthropic' | 'openai', toolCallId: string): LanguageModelV2Prompt => [
    { role: 'user', content: [{ type: 'text', text: 'search for this' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'I will search.' },
        {
          type: 'tool-call',
          toolCallId,
          toolName: 'web_search',
          input: { query: 'Mastra' },
          providerExecuted: true,
          providerOptions: { [provider]: { itemId: toolCallId } },
        } as any,
        { type: 'text', text: 'Search complete.' },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId,
          toolName: 'web_search',
          output: { type: 'text', value: 'result' },
          providerOptions: { [provider]: { itemId: toolCallId } },
        } as any,
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'summarize it' }] },
  ];

  it('strips Anthropic hosted-tool pairs before an OpenAI Responses request', () => {
    const result = stripForeignProviderExecutedTools.applyToPrompt!({
      prompt: hostedToolPrompt('anthropic', 'srvtoolu_abc123'),
      model: { provider: 'openai.responses', modelId: 'gpt-5' },
    });

    expect(result).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'search for this' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will search.' },
          { type: 'text', text: 'Search complete.' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'summarize it' }] },
    ]);
  });

  it('strips OpenAI hosted-tool pairs before an Anthropic request', () => {
    const result = stripForeignProviderExecutedTools.applyToPrompt!({
      prompt: hostedToolPrompt('openai', 'ws_abc123'),
      model: { provider: 'anthropic.messages', modelId: 'claude-sonnet-4-5' },
    });

    expect(result?.some(message => message.role === 'tool')).toBe(false);
    expect((result?.[1]?.content as any[]).map(part => part.type)).toEqual(['text', 'text']);
  });

  it('preserves same-provider hosted-tool history', () => {
    const prompt = hostedToolPrompt('anthropic', 'srvtoolu_abc123');
    const result = stripForeignProviderExecutedTools.applyToPrompt!({
      prompt,
      model: { provider: 'anthropic.messages', modelId: 'claude-sonnet-4-5' },
    });

    expect(result).toBeUndefined();
  });

  it('preserves OpenAI hosted-tool history for OpenAI-compatible destinations', () => {
    const prompt = hostedToolPrompt('openai', 'ws_abc123');
    const result = stripForeignProviderExecutedTools.applyToPrompt!({
      prompt,
      model: { provider: 'azure-openai.responses', modelId: 'gpt-5' },
    });

    expect(result).toBeUndefined();
  });

  it('does not remove client-executed tool pairs', () => {
    const prompt = hostedToolPrompt('anthropic', 'call_abc123');
    delete (prompt[1].content as any[])[1].providerExecuted;

    const result = stripForeignProviderExecutedTools.applyToPrompt!({
      prompt,
      model: { provider: 'openai.responses', modelId: 'gpt-5' },
    });

    expect(result).toBeUndefined();
  });
});

// #28190: hosted results live inside assistant messages after MessageList conversion.
describe('model switches after hosted tool results', () => {
  it.each([
    ['openai', 'anthropic', false],
    ['anthropic', 'openai', false],
    ['openai', 'openai', false],
    ['anthropic', 'anthropic', false],
    ['openai', 'anthropic', true],
    ['anthropic', 'openai', true],
  ] as const)(
    'replays complete tool pairs when switching from %s to %s (mixed history: %s) (#28190)',
    async (source, destination, mixedHistory) => {
      const sourceModel = new MockLanguageModelV2({
        provider: 'vercel',
        modelId: `${source}/source-model`,
        doStream: async () => ({
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            ...['page-1', 'page-2'].flatMap((toolCallId, index) => [
              {
                type: 'tool-call' as const,
                toolCallId,
                toolName: 'web_fetch',
                input: JSON.stringify({ url: `https://example.com/${toolCallId}` }),
                providerExecuted: true,
                providerMetadata: { [mixedHistory && index === 1 ? destination : source]: { itemId: toolCallId } },
              },
              {
                type: 'tool-result' as const,
                toolCallId,
                toolName: 'web_fetch',
                result: `Content of ${toolCallId}`,
                providerExecuted: true,
              },
            ]),
            { type: 'text-start', id: 'summary' },
            { type: 'text-delta', id: 'summary', delta: 'Fetched both pages.' },
            { type: 'text-end', id: 'summary' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        }),
      });
      const firstAgent = new Agent({
        id: 'hosted-tools',
        name: 'Hosted tools',
        instructions: 'Fetch both pages.',
        model: sourceModel,
      });
      const firstStream = await firstAgent.stream('Fetch two pages.', { maxSteps: 1 });
      const first = await firstStream.getFullOutput();
      expect(first.text).toBe('Fetched both pages.');
      const history = first.messages;
      const before = structuredClone(history);
      const storedCalls = history
        .flatMap(message => message.content.parts)
        .filter(part => part.type === 'tool-invocation');
      expect(storedCalls).toHaveLength(2);
      expect(storedCalls.every(part => part.toolInvocation.state === 'result')).toBe(true);

      const prompts: LanguageModelV2Prompt[] = [];
      const secondModel = new MockLanguageModelV2({
        provider: 'vercel',
        modelId: `${destination}/destination-model`,
        doStream: async ({ prompt }) => {
          prompts.push(prompt);
          return {
            stream: convertArrayToReadableStream([
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 'answer' },
              { type: 'text-delta', id: 'answer', delta: 'Follow-up accepted.' },
              { type: 'text-end', id: 'answer' },
              { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
            ]),
          };
        },
      });
      const secondAgent = new Agent({
        id: 'hosted-tools',
        name: 'Hosted tools',
        instructions: 'Answer the follow-up.',
        model: secondModel,
      });
      const secondStream = await secondAgent.stream([...history, { role: 'user', content: 'Summarize the pages.' }]);
      const second = await secondStream.getFullOutput();
      expect(second.text).toBe('Follow-up accepted.');
      expect(prompts).toHaveLength(1);
      for (const prompt of prompts) {
        // Hosted pairs must stay embedded in the assistant message, not move to standalone tool messages.
        expect(prompt.filter(message => message.role === 'tool')).toEqual([]);
        const parts = prompt.flatMap(message => (message.role === 'assistant' ? message.content : []));
        const calls = parts.filter(part => part.type === 'tool-call');
        const results = parts.filter(part => part.type === 'tool-result');
        // Every result crossing the provider boundary must still have its call.
        expect(results.map(part => part.toolCallId)).toEqual(calls.map(part => part.toolCallId));
        const expectedIds = source === destination ? ['page-1', 'page-2'] : mixedHistory ? ['page-2'] : [];
        expect(calls.map(part => part.toolCallId)).toEqual(expectedIds);
        expect(results.map(part => part.toolCallId)).toEqual(expectedIds);
        if (mixedHistory) {
          expect(results).toContainEqual(
            expect.objectContaining({ toolCallId: 'page-2', output: { type: 'text', value: 'Content of page-2' } }),
          );
        }
        expect(parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Fetched both pages.' }));
      }
      expect(history).toEqual(before);
    },
  );
});

describe('anthropicStripForeignReasoningContent', () => {
  it('strips foreign reasoning parts from assistant messages when model is Anthropic', () => {
    const result = anthropicStripForeignReasoningContent.applyToPrompt!({
      prompt: promptWithReasoning(),
      model: { provider: 'anthropic.messages', modelId: 'claude-haiku-4-5-20251001' },
    });

    expect(result).toBeDefined();
    const assistant = result!.find(m => m.role === 'assistant')!;
    expect((assistant.content as any[]).map(p => p.type)).toEqual(['text']);
  });

  it('preserves Anthropic-native reasoning parts', () => {
    const prompt: LanguageModelV2Prompt = [
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'native thinking',
            providerOptions: { anthropic: { signature: 'sig' } },
          },
          { type: 'text', text: 'answer' },
        ],
      },
    ];

    const result = anthropicStripForeignReasoningContent.applyToPrompt!({
      prompt,
      model: { provider: 'anthropic.messages', modelId: 'claude-haiku-4-5-20251001' },
    });

    expect(result).toBeUndefined();
  });

  it('returns undefined when the model is not Anthropic', () => {
    const result = anthropicStripForeignReasoningContent.applyToPrompt!({
      prompt: promptWithReasoning(),
      model: { provider: 'openai.chat', modelId: 'gpt-4o' },
    });
    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Trailing assistant protection (Anthropic "thinking blocks in the latest
// assistant message cannot be modified")
// ---------------------------------------------------------------------------

describe('trailing assistant message protection', () => {
  const anthropicModel = { provider: 'anthropic.messages', modelId: 'claude-opus-4-6' };

  /** Active tool-use continuation: last assistant is followed only by tool messages. */
  function toolContinuationPrompt(): LanguageModelV2Prompt {
    return [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          // Historical assistant turn with a strippable part
          { type: 'reasoning', text: 'old foreign reasoning' },
          { type: 'text', text: 'earlier answer' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'do the thing' }] },
      {
        role: 'assistant',
        content: [
          // Unsigned interleaved thinking (no anthropic metadata) — must NOT be
          // stripped from the latest assistant message.
          { type: 'reasoning', text: 'live thinking' },
          // Signed-but-empty block — must also survive untouched.
          { type: 'reasoning', text: '', providerOptions: { anthropic: { signature: 'sig-live' } } },
          { type: 'tool-call', toolCallId: 'call-1', toolName: 'doThing', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'call-1', toolName: 'doThing', output: { type: 'text', value: 'ok' } },
        ],
      },
    ];
  }

  it('foreign-reasoning strip skips the trailing assistant of a tool continuation', () => {
    const result = anthropicStripForeignReasoningContent.applyToPrompt!({
      prompt: toolContinuationPrompt(),
      model: anthropicModel,
    });

    expect(result).toBeDefined();
    // Historical assistant stripped
    expect((result![1].content as any[]).map(p => p.type)).toEqual(['text']);
    // Trailing assistant untouched
    expect((result![3].content as any[]).map(p => p.type)).toEqual(['reasoning', 'reasoning', 'tool-call']);
  });

  it('strips foreign reasoning from a trailing tool continuation after switching to Anthropic', () => {
    const prompt: LanguageModelV2Prompt = [
      { role: 'user', content: [{ type: 'text', text: 'do the thing' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: '',
            providerOptions: {
              openai: {
                itemId: 'rs_123',
                reasoningEncryptedContent: 'encrypted-reasoning',
              },
            },
          },
          { type: 'tool-call', toolCallId: 'call-1', toolName: 'doThing', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'call-1', toolName: 'doThing', output: { type: 'text', value: 'ok' } },
        ],
      },
    ];

    const result = anthropicStripForeignReasoningContent.applyToPrompt!({
      prompt,
      model: anthropicModel,
    });

    expect(result).toBeDefined();
    expect((result![1].content as any[]).map(p => p.type)).toEqual(['tool-call']);
  });

  it('still strips the last assistant message when a new user turn follows it', () => {
    const prompt = toolContinuationPrompt();
    prompt.push({ role: 'user', content: [{ type: 'text', text: 'next question' }] });

    const result = anthropicStripForeignReasoningContent.applyToPrompt!({
      prompt,
      model: anthropicModel,
    });

    expect(result).toBeDefined();
    expect((result![3].content as any[]).map(p => p.type)).toEqual(['reasoning', 'tool-call']);
  });

  it('omits assistant messages that become empty after stripping foreign reasoning', () => {
    const prompt: LanguageModelV2Prompt = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: 'foreign thinking only',
            providerOptions: { openai: { itemId: 'rs_123' } },
          },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'what is 2+2?' }] },
    ];

    const result = anthropicStripForeignReasoningContent.applyToPrompt!({
      prompt,
      model: anthropicModel,
    });

    expect(result).toBeDefined();
    expect(result!.length).toBe(2);
    expect(result![0].role).toBe('user');
    expect(result![1].role).toBe('user');
  });
});

describe('azureSystemReminderTransform', () => {
  const prompt: LanguageModelV2Prompt = [
    {
      role: 'system',
      content: 'Reminders use <system-reminder>context</system-reminder> wrappers.',
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: '<system-reminder>Continue from memory.</system-reminder>' },
        {
          type: 'text',
          text: '<system-reminder type="temporal-gap" precedesMessageId="msg-2">11 hours later</system-reminder>',
        },
        { type: 'text', text: '<system-reminder kind="reference-image" /> and <system-reminder/>' },
        { type: 'text', text: '<system-reminderX>Do not rewrite this.</system-reminderX>' },
        { type: 'file', data: 'ZmFrZQ==', mediaType: 'image/png' },
      ],
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: '<system-reminder>Assistant text is unchanged.</system-reminder>' }],
    },
  ];

  it('rewrites memory reminder tags in Azure-bound system and user text', () => {
    const result = azureSystemReminderTransform.applyToPrompt!({
      prompt,
      model: { provider: 'azure-openai.chat', modelId: 'gpt-4o' },
    });

    expect(result).toEqual([
      {
        role: 'system',
        content: 'Reminders use <memory-context>context</memory-context> wrappers.',
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: '<memory-context>Continue from memory.</memory-context>' },
          {
            type: 'text',
            text: '<memory-context type="temporal-gap" precedesMessageId="msg-2">11 hours later</memory-context>',
          },
          { type: 'text', text: '<memory-context kind="reference-image" /> and <memory-context/>' },
          { type: 'text', text: '<system-reminderX>Do not rewrite this.</system-reminderX>' },
          { type: 'file', data: 'ZmFrZQ==', mediaType: 'image/png' },
        ],
      },
      prompt[2],
    ]);
    expect(prompt[0].content).toContain('<system-reminder>');
    expect((prompt[1].content as any[])[0].text).toContain('<system-reminder>');
  });

  it('returns undefined for non-Azure models and prompts without reminder tags', () => {
    expect(azureSystemReminderTransform.applyToPrompt!({ prompt, model: 'openai/gpt-4o' })).toBeUndefined();
    expect(
      azureSystemReminderTransform.applyToPrompt!({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
        model: 'azure/gpt-4o',
      }),
    ).toBeUndefined();
  });
});

describe('cerebrasStripReasoningContent', () => {
  it('strips reasoning parts from assistant messages when model is cerebras', () => {
    const prompt = promptWithReasoning();
    const result = cerebrasStripReasoningContent.applyToPrompt!({
      prompt,
      model: { provider: 'cerebras.chat', modelId: 'zai-glm-4.7' },
    });

    expect(result).toBeDefined();
    const assistant = result!.find(m => m.role === 'assistant')!;
    expect(Array.isArray(assistant.content)).toBe(true);
    expect((assistant.content as any[]).map(p => p.type)).toEqual(['text']);
    // Original prompt is untouched (immutable rewrite).
    const origAssistant = prompt.find(m => m.role === 'assistant')!;
    expect((origAssistant.content as any[]).map(p => p.type)).toEqual(['reasoning', 'text']);
  });

  it('preserves text and tool-call parts on assistant messages', () => {
    const prompt: LanguageModelV2Prompt = [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'search',
            input: { q: 'x' },
          },
          { type: 'text', text: 'done' },
        ],
      },
    ];
    const result = cerebrasStripReasoningContent.applyToPrompt!({
      prompt,
      model: { provider: 'cerebras.chat', modelId: 'zai-glm-4.7' },
    });

    expect(result).toBeDefined();
    const assistant = result![0]!;
    expect((assistant.content as any[]).map(p => p.type)).toEqual(['tool-call', 'text']);
  });

  it('returns undefined when the model is not cerebras', () => {
    const result = cerebrasStripReasoningContent.applyToPrompt!({
      prompt: promptWithReasoning(),
      model: { provider: 'openai.chat', modelId: 'gpt-4o' },
    });
    expect(result).toBeUndefined();
  });

  it('returns undefined when no assistant message has a reasoning part', () => {
    const prompt: LanguageModelV2Prompt = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'search',
            input: {},
          },
        ],
      },
    ];
    const result = cerebrasStripReasoningContent.applyToPrompt!({
      prompt,
      model: { provider: 'cerebras.chat', modelId: 'zai-glm-4.7' },
    });
    expect(result).toBeUndefined();
  });

  it('does not touch user messages', () => {
    // Real-world prompts won't have user reasoning parts, but the rule should
    // remain assistant-scoped regardless.
    const prompt: LanguageModelV2Prompt = [
      { role: 'user', content: [{ type: 'text', text: 'ask' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'answer' },
        ],
      },
    ];
    const result = cerebrasStripReasoningContent.applyToPrompt!({
      prompt,
      model: { provider: 'cerebras.chat', modelId: 'zai-glm-4.7' },
    });
    expect(result).toBeDefined();
    expect(result![0]).toEqual(prompt[0]);
  });
});

describe('ProviderHistoryCompat.processLLMRequest', () => {
  it('rewrites memory reminders in Azure-bound prompts', async () => {
    const handler = new ProviderHistoryCompat();
    const prompt: LanguageModelV2Prompt = [
      { role: 'system', content: 'Use <system-reminder> tags.' },
      { role: 'user', content: [{ type: 'text', text: '<system-reminder>Continue.</system-reminder>' }] },
    ];

    const result = await handler.processLLMRequest(
      makeRequestArgs(prompt, { provider: 'azure.responses', modelId: 'gpt-4o' }),
    );

    expect(result).toEqual({
      prompt: [
        { role: 'system', content: 'Use <memory-context> tags.' },
        { role: 'user', content: [{ type: 'text', text: '<memory-context>Continue.</memory-context>' }] },
      ],
    });
    expect(prompt[0].content).toBe('Use <system-reminder> tags.');
  });

  it.each([
    ['strips reasoning parts from the prompt on cerebras', 'cerebras.chat', 'zai-glm-4.7'],
    ['strips foreign reasoning parts from the prompt on Anthropic', 'anthropic.messages', 'claude-haiku-4-5-20251001'],
    [
      'strips reasoning when a generic provider object has a cerebras-prefixed modelId',
      'openai-compatible.chat',
      'cerebras/zai-glm-4.7',
    ],
  ] as const)('%s', async (_title, provider, modelId) => {
    const handler = new ProviderHistoryCompat();
    const args = makeRequestArgs(promptWithReasoning(), {
      provider,
      modelId,
    });

    const result = await handler.processLLMRequest(args);

    expect(result).toEqual({ prompt: expect.any(Array) });
    const assistant = (result as { prompt: LanguageModelV2Prompt }).prompt.find(m => m.role === 'assistant')!;
    expect((assistant.content as any[]).map(p => p.type)).toEqual(['text']);
  });

  it('keeps Claude 5.x signed thinking blocks with omitted (empty) text on every request (#28309)', async () => {
    const handler = new ProviderHistoryCompat();
    const prompt: LanguageModelV2Prompt = [
      { role: 'user', content: [{ type: 'text', text: 'roll' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '', providerOptions: { anthropic: { signature: 'sig-1' } } },
          { type: 'tool-call', toolCallId: 'call-1', toolName: 'roll', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'call-1', toolName: 'roll', output: { type: 'text', value: '4' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: '', providerOptions: { anthropic: { signature: 'sig-2' } } },
          { type: 'tool-call', toolCallId: 'call-2', toolName: 'roll', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'call-2', toolName: 'roll', output: { type: 'text', value: '5' } },
        ],
      },
    ];

    const result = await handler.processLLMRequest(
      makeRequestArgs(prompt, { provider: 'anthropic.messages', modelId: 'claude-sonnet-5-5' }),
    );

    // Any rewrite would change the cached prefix; the prompt must go out untouched.
    expect(result).toBeUndefined();
  });

  it('strips foreign provider-executed tool pairs through the built-in rule set', async () => {
    const handler = new ProviderHistoryCompat();
    const prompt: LanguageModelV2Prompt = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Before' },
          {
            type: 'tool-call',
            toolCallId: 'srvtoolu_123',
            toolName: 'web_search',
            input: { query: 'weather' },
            providerExecuted: true,
            providerOptions: { anthropic: { type: 'server_tool_use' } },
          },
          { type: 'text', text: 'After' },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'srvtoolu_123',
            toolName: 'web_search',
            output: { type: 'json', value: { temperature: 72 } },
            providerOptions: { anthropic: { type: 'web_search_tool_result' } },
          },
        ],
      },
    ];

    const result = await handler.processLLMRequest(
      makeRequestArgs(prompt, { provider: 'openai.responses', modelId: 'gpt-5' }),
    );

    expect(result).toEqual({
      prompt: [
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Before' },
            { type: 'text', text: 'After' },
          ],
        },
      ],
    });
  });

  it('returns undefined when nothing needs to change', async () => {
    const handler = new ProviderHistoryCompat();
    const prompt: LanguageModelV2Prompt = [
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'search',
            input: {},
          },
        ],
      },
    ];
    const args = makeRequestArgs(prompt, { provider: 'cerebras.chat', modelId: 'zai-glm-4.7' });
    expect(await handler.processLLMRequest(args)).toBeUndefined();
  });

  it('returns undefined for non-cerebras models even if reasoning is present', async () => {
    const handler = new ProviderHistoryCompat();
    const args = makeRequestArgs(promptWithReasoning(), {
      provider: 'openai.chat',
      modelId: 'gpt-4o',
    });
    expect(await handler.processLLMRequest(args)).toBeUndefined();
  });

  it('runs custom prompt compat rules after built-in prompt rewrites', async () => {
    const customRule: CompatRule = {
      name: 'custom-mark-provider-prompt',
      applyToPrompt: ({ prompt, model }) => {
        const assistant = prompt.find(m => m.role === 'assistant')!;
        expect((assistant.content as any[]).map(p => p.type)).toEqual(['text']);
        return [
          ...prompt,
          {
            role: 'user',
            content: [{ type: 'text', text: `custom:${(model as any).provider}` }],
          },
        ];
      },
    };
    const handler = new ProviderHistoryCompat({ additionalRules: [customRule] });
    const args = makeRequestArgs(promptWithReasoning(), {
      provider: 'cerebras.chat',
      modelId: 'zai-glm-4.7',
    });

    const result = await handler.processLLMRequest(args);

    expect(result).toEqual({ prompt: expect.any(Array) });
    expect((result as { prompt: LanguageModelV2Prompt }).prompt.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'custom:cerebras.chat' }],
    });
  });
});

describe('ProcessorRunner.runProcessLLMRequest', () => {
  it('runs ProviderHistoryCompat when explicitly configured', async () => {
    const runner = new ProcessorRunner({
      inputProcessors: [new ProviderHistoryCompat()],
      outputProcessors: [],
      logger: mockLogger,
      agentName: 'test-agent',
    });

    const result = await runner.runProcessLLMRequest({
      prompt: promptWithReasoning(),
      model: { provider: 'openai-compatible.chat', modelId: 'cerebras/zai-glm-4.7' },
      stepNumber: 0,
      steps: [],
    });

    const assistant = result.prompt.find(m => m.role === 'assistant')!;
    expect((assistant.content as any[]).map(p => p.type)).toEqual(['text']);
  });

  it('does not auto-inject ProviderHistoryCompat for provider models', async () => {
    const runner = new ProcessorRunner({
      inputProcessors: [],
      outputProcessors: [],
      logger: mockLogger,
      agentName: 'test-agent',
    });

    const result = await runner.runProcessLLMRequest({
      prompt: promptWithReasoning(),
      model: { provider: 'anthropic.messages', modelId: 'claude-haiku-4-5-20251001' },
      stepNumber: 0,
      steps: [],
    });

    const assistant = result.prompt.find(m => m.role === 'assistant')!;
    expect((assistant.content as any[]).map(p => p.type)).toEqual(['reasoning', 'text']);
  });
});

// ---------------------------------------------------------------------------
// anthropic-strip-foreign-signed-reasoning (reactive cross-provider backstop)
// ---------------------------------------------------------------------------

describe('anthropicStripForeignSignedReasoning', () => {
  const KIMI = 'kimi-for-coding';
  const ANTHROPIC = 'anthropic.messages';

  /** A persisted assistant turn with signed thinking, stamped with the provider that produced it. */
  const stampedSignedAssistant = (
    provider: string,
    options: { signature?: string; redactedData?: string; text?: string } = {},
  ) => {
    const anthropic: Record<string, unknown> = {};
    if (options.signature !== undefined) anthropic.signature = options.signature;
    if (options.redactedData !== undefined) anthropic.redactedData = options.redactedData;
    const text = options.text ?? 'thinking that was signed';
    return {
      id: `msg-${provider}-${options.signature ?? options.redactedData ?? 'unsigned'}`,
      role: 'assistant' as const,
      content: {
        format: 2 as const,
        metadata: { provider },
        parts: [
          {
            // Canonical V2 stored reasoning shape (AIV5Adapter writes
            // `reasoning` + `details`, not `text`).
            type: 'reasoning' as const,
            reasoning: text,
            details: [{ type: 'text' as const, text }],
            ...(Object.keys(anthropic).length > 0 ? { providerMetadata: { anthropic } } : {}),
          },
          { type: 'text' as const, text: 'the visible answer' },
        ],
      },
      createdAt: new Date(),
    };
  };

  /** A persisted assistant turn that holds ONLY signed thinking (no visible text). */
  const thinkingOnlyAssistant = (provider: string, signature: string) => {
    const message = stampedSignedAssistant(provider, { signature }) as any;
    message.id = `msg-${provider}-thinking-only-${signature}`;
    message.content.parts = message.content.parts.filter((p: any) => p.type === 'reasoning');
    return message;
  };

  describe('preemptive applyToPrompt', () => {
    const promptSignatures = (prompt: LanguageModelV2Prompt) =>
      prompt.flatMap(message =>
        Array.isArray(message.content)
          ? message.content
              .filter(part => part.type === 'reasoning')
              .map(
                part =>
                  (part as { providerOptions?: { anthropic?: { signature?: unknown; redactedData?: unknown } } })
                    .providerOptions?.anthropic,
              )
              .flatMap(anthropic => [anthropic?.signature ?? anthropic?.redactedData])
          : [],
      );

    const promptAssistantContent = (prompt: LanguageModelV2Prompt) =>
      prompt.filter(message => message.role === 'assistant').flatMap(message => message.content as any[]);

    const runRequest = (handler: ProviderHistoryCompat, messageList: MessageList, provider: string) =>
      handler.processLLMRequest({
        ...makeRequestArgs(messageList.get.all.aiV5.prompt(), { provider }),
        messageList,
      });

    it('drops foreign signed reasoning from the outbound prompt (kimi turn, anthropic target)', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      messageList.add([stampedSignedAssistant(KIMI, { signature: 'kimi-sig' })], 'response');
      messageList.add([createUserMessage('continue on claude')], 'input');

      const result = await runRequest(handler, messageList, ANTHROPIC);

      expect(result).toEqual({ prompt: expect.any(Array) });
      const prompt = (result as { prompt: LanguageModelV2Prompt }).prompt;
      expect(promptSignatures(prompt)).toEqual([]);
      // The visible text of the foreign turn is kept.
      expect(promptAssistantContent(prompt).map(part => part.type)).toEqual(['text']);
    });

    it('drops foreign signed reasoning in the other direction (anthropic turn, kimi target)', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      messageList.add([stampedSignedAssistant(ANTHROPIC, { signature: 'anthropic-sig' })], 'response');
      messageList.add([createUserMessage('continue on kimi')], 'input');

      const result = await runRequest(handler, messageList, KIMI);

      expect(result).toEqual({ prompt: expect.any(Array) });
      expect(promptSignatures((result as { prompt: LanguageModelV2Prompt }).prompt)).toEqual([]);
    });

    it('keeps the target provider’s own signed reasoning', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      messageList.add([stampedSignedAssistant(ANTHROPIC, { signature: 'anthropic-sig' })], 'response');
      messageList.add([createUserMessage('keep going')], 'input');

      const result = await runRequest(handler, messageList, ANTHROPIC);

      expect(result).toBeUndefined();
    });

    it('drops only the foreign turn when providers are interleaved', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      messageList.add([stampedSignedAssistant(KIMI, { signature: 'kimi-sig' })], 'response');
      messageList.add([createUserMessage('switch to claude')], 'input');
      messageList.add([stampedSignedAssistant(ANTHROPIC, { signature: 'anthropic-sig' })], 'response');
      messageList.add([createUserMessage('keep going on claude')], 'input');

      const result = await runRequest(handler, messageList, ANTHROPIC);

      const prompt = (result as { prompt: LanguageModelV2Prompt }).prompt;
      expect(promptSignatures(prompt)).toEqual(['anthropic-sig']);
    });

    it('drops foreign redactedData blocks the same way', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      messageList.add([stampedSignedAssistant(KIMI, { redactedData: 'kimi-redacted' })], 'response');
      messageList.add([createUserMessage('continue on claude')], 'input');

      const result = await runRequest(handler, messageList, ANTHROPIC);

      expect(promptSignatures((result as { prompt: LanguageModelV2Prompt }).prompt)).toEqual([]);
    });

    it('drops foreign signed reasoning on the trailing assistant turn too (no protected-index exemption)', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      messageList.add([createUserMessage('do a thing on kimi')], 'input');
      messageList.add([stampedSignedAssistant(KIMI, { signature: 'kimi-sig' })], 'response');

      const result = await runRequest(handler, messageList, ANTHROPIC);

      expect(promptSignatures((result as { prompt: LanguageModelV2Prompt }).prompt)).toEqual([]);
    });

    it('removes a turn emptied of all content by the drop (Anthropic rejects empty assistant content)', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      messageList.add([thinkingOnlyAssistant(KIMI, 'kimi-sig')], 'response');
      messageList.add([createUserMessage('continue on claude')], 'input');

      const result = await runRequest(handler, messageList, ANTHROPIC);

      const prompt = (result as { prompt: LanguageModelV2Prompt }).prompt;
      // The thinking-only foreign turn loses its only part; the message itself
      // must be removed rather than sent with `content: []`.
      expect(prompt.filter(message => message.role === 'assistant')).toEqual([]);
    });

    it('leaves unstamped history untouched', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      const unstamped = stampedSignedAssistant(KIMI, { signature: 'legacy-sig' }) as any;
      delete unstamped.content.metadata.provider;
      messageList.add([unstamped], 'response');
      messageList.add([createUserMessage('continue on claude')], 'input');

      const result = await runRequest(handler, messageList, ANTHROPIC);

      // Nothing provably foreign -> no change from this rule. (Other rules
      // keep the anthropic-keyed reasoning too.)
      expect(result).toBeUndefined();
    });

    it('does nothing without a message list', async () => {
      const handler = new ProviderHistoryCompat();
      const messageList = new MessageList({ threadId: 'test-thread' });
      messageList.add([stampedSignedAssistant(KIMI, { signature: 'kimi-sig' })], 'response');
      messageList.add([createUserMessage('continue on claude')], 'input');

      const result = await handler.processLLMRequest(
        makeRequestArgs(messageList.get.all.aiV5.prompt(), { provider: ANTHROPIC }),
      );

      expect(result).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// openai-orphan-item-id (#22291)
// ---------------------------------------------------------------------------

describe('openaiOrphanItemId', () => {
  const ORPHAN_ID = 'msg_68ab1c9f0orphan';
  const REASONING_ID = 'rs_68ab1c9f0reason';

  /** The real OpenAI 400 from #22291. */
  function createOrphanItemError() {
    const message =
      `Item '${ORPHAN_ID}' of type 'message' was provided without its required ` +
      `'reasoning' item: '${REASONING_ID}'.`;
    return new APICallError({
      message,
      url: 'https://api.openai.com/v1/responses',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message, type: 'invalid_request_error', code: null } }),
      isRetryable: false,
    });
  }

  /** The sibling `fc_…` variant already fixed by #19408 — must NOT match this rule. */
  function createOrphanFunctionCallError() {
    const message =
      `Item 'fc_68ab1c9f0tool' of type 'function_call' was provided without its required ` +
      `'reasoning' item: '${REASONING_ID}'.`;
    return new APICallError({
      message,
      url: 'https://api.openai.com/v1/responses',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message, type: 'invalid_request_error' } }),
      isRetryable: false,
    });
  }

  /** Assistant message carrying an OpenAI itemId on its text part and no reasoning part. */
  function orphanAssistant(itemId: string = ORPHAN_ID) {
    return {
      id: `msg-orphan-${itemId}`,
      role: 'assistant' as const,
      content: {
        format: 2 as const,
        parts: [
          {
            type: 'text' as const,
            text: 'Lyon has a population of 522,969.',
            providerMetadata: {
              openai: {
                itemId,
                cachedPromptTokens: 1024,
                reasoningTokens: 256,
                logprobs: [{ token: 'Lyon', logprob: -0.01 }],
              },
            },
          },
        ],
      },
      createdAt: new Date(),
    };
  }

  /** A healthy assistant message: itemId present AND a reasoning part alongside it. */
  function healthyAssistant() {
    return {
      id: 'msg-healthy',
      role: 'assistant' as const,
      content: {
        format: 2 as const,
        parts: [
          {
            type: 'reasoning' as const,
            text: 'Recall the population figure.',
            providerMetadata: { openai: { itemId: REASONING_ID } },
          },
          {
            type: 'text' as const,
            text: 'About 522,969.',
            providerMetadata: { openai: { itemId: 'msg_healthy_text' } },
          },
        ],
      },
      createdAt: new Date(),
    };
  }

  function orphanArgs(
    build: (list: MessageList) => void,
    overrides: Partial<ProcessAPIErrorArgs> = {},
  ): ProcessAPIErrorArgs {
    const messageList = new MessageList({ threadId: 'test-thread' });
    build(messageList);
    return {
      error: createOrphanItemError(),
      messages: messageList.get.all.db(),
      messageList,
      stepNumber: 0,
      steps: [],
      state: {},
      retryCount: 0,
      abort: (() => {
        throw new Error('abort');
      }) as any,
      ...overrides,
    };
  }

  function textPartMetadata(args: ProcessAPIErrorArgs, messageId: string) {
    const msg = args.messageList.get.all.db().find(m => m.id === messageId);
    const part = msg!.content.parts.find(p => p.type === 'text');
    return (part as { providerMetadata?: { openai?: Record<string, unknown> } }).providerMetadata?.openai;
  }

  // --- SC4: the corrupted history recovers instead of hard-failing -----------

  it('A1: signals a retry when OpenAI rejects an orphaned message item', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add([orphanAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    const result = await handler.processAPIError(args);

    expect(result).toEqual({ retry: true });
  });

  it('A2: strips the orphaned itemId so the replay no longer sends an item_reference', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add([orphanAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    await handler.processAPIError(args);

    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).not.toHaveProperty('itemId');
  });

  // --- SC5: nothing else under providerMetadata.openai is collateral --------

  it('A3: preserves every other providerMetadata.openai field', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add([orphanAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    await handler.processAPIError(args);

    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).toEqual({
      cachedPromptTokens: 1024,
      reasoningTokens: 256,
      logprobs: [{ token: 'Lyon', logprob: -0.01 }],
    });
  });

  // --- Blast-radius guards --------------------------------------------------

  it('A4: leaves a healthy itemId+reasoning message untouched', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add([healthyAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    await handler.processAPIError(args);

    expect(textPartMetadata(args, 'msg-healthy')).toEqual({ itemId: 'msg_healthy_text' });
  });

  it('A5: does not fire on a rate-limit error', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(
      list => {
        list.add([createUserMessage('population of Lyon?')], 'input');
        list.add([orphanAssistant()], 'memory');
        list.add([createUserMessage('and Paris?')], 'input');
      },
      { error: createRateLimitError() },
    );

    const result = await handler.processAPIError(args);

    expect(result).toBeUndefined();
    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).toHaveProperty('itemId', ORPHAN_ID);
  });

  it('A6: does not claim the fc_… variant already handled by #19408', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(
      list => {
        list.add([createUserMessage('population of Lyon?')], 'input');
        list.add([orphanAssistant()], 'memory');
        list.add([createUserMessage('and Paris?')], 'input');
      },
      { error: createOrphanFunctionCallError() },
    );

    const result = await handler.processAPIError(args);

    expect(result).toBeUndefined();
    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).toHaveProperty('itemId', ORPHAN_ID);
  });

  it('A7b: repairs the orphan anyway when the preceding assistant row already paired its own reasoning with its own text', async () => {
    // A preceding row that is self-consistent is not cover for the row after it. Treating it as
    // cover would leave a genuine orphan unrepaired, and the retry would hit the same 400 with
    // retryCount === 1 -- a hard failure instead of a recovery.
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add([healthyAssistant()], 'memory');
      list.add([orphanAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    const result = await handler.processAPIError(args);

    expect(result).toEqual({ retry: true });
    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).not.toHaveProperty('itemId');
    // ...and the healthy row is still untouched.
    expect(textPartMetadata(args, 'msg-healthy')).toEqual({ itemId: 'msg_healthy_text' });
  });

  it('A8: repairs every orphan-shaped message in a mixed history, and only those', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add([healthyAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
      list.add([orphanAssistant()], 'memory');
      list.add([createUserMessage('and Rome?')], 'input');
      list.add([orphanAssistant('msg_second_orphan')], 'memory');
      list.add([createUserMessage('and Oslo?')], 'input');
    });

    await handler.processAPIError(args);

    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).not.toHaveProperty('itemId');
    expect(textPartMetadata(args, 'msg-orphan-msg_second_orphan')).not.toHaveProperty('itemId');
    expect(textPartMetadata(args, 'msg-healthy')).toEqual({ itemId: 'msg_healthy_text' });
  });

  it('A9: strips every orphaned text part on a multi-part message', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add(
        [
          {
            id: 'msg-multi',
            role: 'assistant' as const,
            content: {
              format: 2 as const,
              parts: [
                { type: 'text' as const, text: 'first', providerMetadata: { openai: { itemId: 'msg_a', usage: 1 } } },
                { type: 'text' as const, text: 'second', providerMetadata: { openai: { itemId: 'msg_b', usage: 2 } } },
              ],
            },
            createdAt: new Date(),
          },
        ],
        'memory',
      );
      list.add([createUserMessage('and Paris?')], 'input');
    });

    await handler.processAPIError(args);

    const parts = args.messageList.get.all.db().find(m => m.id === 'msg-multi')!.content.parts;
    expect(parts.map((p: any) => p.providerMetadata.openai)).toEqual([{ usage: 1 }, { usage: 2 }]);
  });

  it('A10: does not fire on an unrelated 400', async () => {
    const handler = new ProviderHistoryCompat();
    const unrelated400 = new APICallError({
      message: "Invalid value for 'temperature': expected a number between 0 and 2",
      url: 'https://api.openai.com/v1/responses',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ error: { message: 'Invalid value for temperature' } }),
      isRetryable: false,
    });
    const args = orphanArgs(
      list => {
        list.add([createUserMessage('population of Lyon?')], 'input');
        list.add([orphanAssistant()], 'memory');
        list.add([createUserMessage('and Paris?')], 'input');
      },
      { error: unrelated400 },
    );

    const result = await handler.processAPIError(args);

    expect(result).toBeUndefined();
    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).toHaveProperty('itemId', ORPHAN_ID);
  });

  it('A11: documents the collateral — a valid reasoning-free message in a mixed history also loses its itemId', async () => {
    // A non-reasoning Responses model produces messages that are orphan-shaped but perfectly
    // valid. Since `fix` never sees the error, it cannot tell them apart, so they are stripped
    // too. They still replay correctly, by value rather than by reference: what is lost is the
    // item reference, not the turn. Under-stripping, by contrast, ends it.
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('earlier, on a non-reasoning model')], 'input');
      list.add([orphanAssistant('msg_from_gpt41')], 'memory');
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add([orphanAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    await handler.processAPIError(args);

    expect(textPartMetadata(args, 'msg-orphan-msg_from_gpt41')).not.toHaveProperty('itemId');
  });

  it('A12: documents the guard false-negative — an orphan behind an unrelated reasoning row is left alone', async () => {
    // The guard reasons about shape, because the required `rs_…` id named in the error is not
    // available to `fix`. An unrelated reasoning-only row therefore reads as cover and the
    // orphan is skipped. That degrades to today's behavior (the turn fails as it already does);
    // it cannot cause a failure that was not already happening.
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add(
        [
          {
            id: 'msg-unrelated-reasoning',
            role: 'assistant' as const,
            content: {
              format: 2 as const,
              parts: [
                {
                  type: 'reasoning' as const,
                  text: 'unrelated',
                  providerMetadata: { openai: { itemId: 'rs_unrelated' } },
                },
              ],
            },
            createdAt: new Date(),
          },
        ],
        'memory',
      );
      list.add([orphanAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    await handler.processAPIError(args);

    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).toHaveProperty('itemId', ORPHAN_ID);
  });

  it('A7: split-history guard — keeps the itemId when the reasoning sits on the preceding assistant message', async () => {
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add(
        [
          {
            id: 'msg-split-reasoning',
            role: 'assistant' as const,
            content: {
              format: 2 as const,
              parts: [
                {
                  type: 'reasoning' as const,
                  text: 'Recall the figure.',
                  providerMetadata: { openai: { itemId: REASONING_ID } },
                },
              ],
            },
            createdAt: new Date(),
          },
        ],
        'memory',
      );
      list.add([orphanAssistant('msg_split_text')], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    await handler.processAPIError(args);

    expect(textPartMetadata(args, 'msg-orphan-msg_split_text')).toHaveProperty('itemId', 'msg_split_text');
  });

  it('A13: the fix is idempotent — a second call over already-stripped history asks for no retry', async () => {
    // The rule reports a mutation only when it actually stripped something. A `fix` that reported
    // one unconditionally would ask for a retry that cannot change the request, so pin it: once the
    // itemIds are gone, a further call over the same history is silent.
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add([orphanAssistant()], 'memory');
      list.add([createUserMessage('and Paris?')], 'input');
    });

    const first = await handler.processAPIError(args);
    const second = await handler.processAPIError(args);

    expect(first).toEqual({ retry: true });
    expect(second).toBeUndefined();
    expect(textPartMetadata(args, `msg-orphan-${ORPHAN_ID}`)).not.toHaveProperty('itemId');
  });

  // --- Every item reference on the orphan, not only the text one ------------

  it('A14: strips the item id from a tool-invocation part on the same orphaned message', async () => {
    // The error names the `msg_…` item, but the tool call beside it is orphaned for the same
    // reason. Leaving its `fc_…` reference behind spends the one available retry to arrive at
    // the same 400, one item further down the list.
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add(
        [
          {
            id: 'msg-orphan-mixed',
            role: 'assistant' as const,
            content: {
              format: 2 as const,
              parts: [
                {
                  type: 'tool-invocation' as const,
                  toolInvocation: {
                    state: 'result' as const,
                    toolCallId: 'call-1',
                    toolName: 'lookup',
                    args: {},
                    result: { population: 522969 },
                  },
                  providerMetadata: { openai: { itemId: 'fc_orphaned' } },
                },
                {
                  type: 'text' as const,
                  text: 'About 522,969.',
                  providerMetadata: { openai: { itemId: 'msg_orphaned' } },
                },
              ],
            },
            createdAt: new Date(),
          },
        ],
        'memory',
      );
      list.add([createUserMessage('and Paris?')], 'input');
    });

    const result = await handler.processAPIError(args);
    const parts = args.messageList.get.all.db().find(m => m.id === 'msg-orphan-mixed')!.content.parts;
    const metadataOf = (type: string) =>
      (parts.find(p => p.type === type) as { providerMetadata?: { openai?: Record<string, unknown> } }).providerMetadata
        ?.openai;

    expect(result).toEqual({ retry: true });
    expect(metadataOf('tool-invocation')).not.toHaveProperty('itemId');
    expect(metadataOf('text')).not.toHaveProperty('itemId');
  });

  it('A15: repairs an Azure-namespaced orphan on the same footing as an OpenAI one', async () => {
    // Azure serves the same Responses API and raises the same 400; the repo treats the two as
    // one family (`RESPONSE_ITEM_ID_PROVIDERS`), so reading and stripping go through the shared
    // helpers rather than a hard-coded `openai` key.
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add(
        [
          {
            id: 'msg-orphan-azure',
            role: 'assistant' as const,
            content: {
              format: 2 as const,
              parts: [
                {
                  type: 'text' as const,
                  text: 'About 522,969.',
                  providerMetadata: { azure: { itemId: 'msg_azure', cachedPromptTokens: 1024 } },
                },
              ],
            },
            createdAt: new Date(),
          },
        ],
        'memory',
      );
      list.add([createUserMessage('and Paris?')], 'input');
    });

    const result = await handler.processAPIError(args);
    const part = args.messageList.get.all.db().find(m => m.id === 'msg-orphan-azure')!.content.parts[0];
    const azure = (part as { providerMetadata?: { azure?: Record<string, unknown> } }).providerMetadata?.azure;

    expect(result).toEqual({ retry: true });
    expect(azure).toEqual({ cachedPromptTokens: 1024 });
  });

  it('A16: strips ids from both metadata containers on the same part', async () => {
    // The shared lookup reads an id from either container, so a part repaired in only one of
    // them would still report as item-bearing — and would still send the reference that failed.
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add(
        [
          {
            id: 'msg-orphan-options',
            role: 'assistant' as const,
            content: {
              format: 2 as const,
              parts: [
                {
                  type: 'text' as const,
                  text: 'About 522,969.',
                  providerMetadata: { openai: { itemId: 'msg_via_metadata', cachedPromptTokens: 1024 } },
                  providerOptions: { openai: { itemId: 'msg_via_options', reasoningTokens: 256 } },
                } as any,
              ],
            },
            createdAt: new Date(),
          },
        ],
        'memory',
      );
      list.add([createUserMessage('and Paris?')], 'input');
    });

    const result = await handler.processAPIError(args);
    const part = args.messageList.get.all.db().find(m => m.id === 'msg-orphan-options')!.content.parts[0] as {
      providerMetadata?: { openai?: Record<string, unknown> };
      providerOptions?: { openai?: Record<string, unknown> };
    };

    expect(result).toEqual({ retry: true });
    expect(part.providerMetadata?.openai).toEqual({ cachedPromptTokens: 1024 });
    expect(part.providerOptions?.openai).toEqual({ reasoningTokens: 256 });
  });

  it('A17: clears the result half of a tool pair, not just the call id', async () => {
    // A merged tool part keeps the result item under `resultItemId`, and
    // `splitResponsesToolItemReferences` turns that back into an `itemId` on the tool-result
    // part during conversion. Stripping only the call id would leave a live reference into the
    // response that was just rejected, and the repaired request would fail the same way.
    const handler = new ProviderHistoryCompat();
    const args = orphanArgs(list => {
      list.add([createUserMessage('population of Lyon?')], 'input');
      list.add(
        [
          {
            id: 'msg-orphan-pair',
            role: 'assistant' as const,
            content: {
              format: 2 as const,
              parts: [
                {
                  type: 'tool-invocation' as const,
                  toolInvocation: {
                    state: 'result' as const,
                    toolCallId: 'call-1',
                    toolName: 'tool_search',
                    args: {},
                    result: { hits: [] },
                  },
                  providerMetadata: { openai: { itemId: 'tso_call', resultItemId: 'tso_result' } },
                },
                {
                  type: 'tool-invocation' as const,
                  toolInvocation: {
                    state: 'result' as const,
                    toolCallId: 'call-2',
                    toolName: 'tool_search',
                    args: {},
                    result: { hits: [] },
                  },
                  providerOptions: { azure: { itemId: 'tso_call_2', resultItemId: 'tso_result_2' } },
                } as any,
              ],
            },
            createdAt: new Date(),
          },
        ],
        'memory',
      );
      list.add([createUserMessage('and Paris?')], 'input');
    });

    const result = await handler.processAPIError(args);
    const parts = args.messageList.get.all.db().find(m => m.id === 'msg-orphan-pair')!.content.parts;
    const openai = (parts[0] as { providerMetadata?: { openai?: Record<string, unknown> } }).providerMetadata?.openai;
    const azure = (parts[1] as { providerOptions?: { azure?: Record<string, unknown> } }).providerOptions?.azure;

    expect(result).toEqual({ retry: true });
    for (const namespace of [openai, azure]) {
      expect(namespace).not.toHaveProperty('itemId');
      expect(namespace).not.toHaveProperty('resultItemId');
    }
  });
});

describe('anthropicOrphanedThinkingStep', () => {
  /** The real Anthropic 400 from #22798. */
  function createThinkingModifiedError() {
    const message =
      'messages.1.content.1: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified. These blocks must remain as they were in the original response.';
    return new APICallError({
      message,
      url: 'https://api.anthropic.com/v1/messages',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }),
      isRetryable: false,
    });
  }

  const reasoning = (signature: string) => ({
    type: 'reasoning' as const,
    reasoning: '',
    details: [{ type: 'text' as const, text: `thinking ${signature}`, signature }],
    providerMetadata: { anthropic: { signature } },
  });
  const toolInvocation = (toolCallId: string, toolName: string) => ({
    type: 'tool-invocation' as const,
    toolInvocation: { state: 'result' as const, toolCallId, toolName, args: {}, result: 'ok' },
  });
  const assistant = (id: string, parts: MastraDBMessage['content']['parts'], toolNames: string[] = []) => ({
    id,
    role: 'assistant' as const,
    createdAt: new Date(),
    content: {
      format: 2 as const,
      parts,
      toolInvocations: toolNames.map((toolName, i) => toolInvocation(`call-${i}`, toolName).toolInvocation),
    },
  });

  /** Stored by older @mastra/memory: the updateWorkingMemory call was stripped, its thinking kept. */
  const corruptedAssistant = () =>
    assistant(
      'msg-corrupted',
      [
        { type: 'step-start' },
        reasoning('SIG_A'),
        { type: 'step-start' },
        reasoning('SIG_B'),
        { type: 'text', text: 'Done' },
        toolInvocation('call-1', 'lookupWeather'),
      ],
      ['updateWorkingMemory', 'lookupWeather'],
    );

  function argsFor(build: (list: MessageList) => void, overrides: Partial<ProcessAPIErrorArgs> = {}) {
    const messageList = new MessageList({ threadId: 'test-thread' });
    build(messageList);
    return {
      error: createThinkingModifiedError(),
      messages: messageList.get.all.db(),
      messageList,
      stepNumber: 0,
      steps: [],
      state: {},
      retryCount: 0,
      abort: (() => {
        throw new Error('abort');
      }) as any,
      ...overrides,
    } satisfies ProcessAPIErrorArgs;
  }

  const assistantPromptShapes = (list: MessageList) =>
    list.get.all.aiV5
      .prompt()
      .flatMap(message =>
        message.role === 'assistant' && Array.isArray(message.content)
          ? [
              message.content.map(part =>
                part.type === 'reasoning'
                  ? `reasoning:${(part.providerOptions?.anthropic as any)?.signature}`
                  : part.type,
              ),
            ]
          : [],
      );

  it('drops the orphaned thinking step and retries so the replay no longer merges it into the next step', async () => {
    const args = argsFor(list => {
      list.add([createUserMessage('weather?')], 'input');
      list.add([corruptedAssistant()], 'memory');
    });
    expect(assistantPromptShapes(args.messageList)).toEqual([
      ['reasoning:SIG_A'],
      ['reasoning:SIG_B', 'text', 'tool-call'],
    ]);

    const result = await new ProviderHistoryCompat().processAPIError(args);

    expect(result).toEqual({ retry: true });
    expect(assistantPromptShapes(args.messageList)).toEqual([['reasoning:SIG_B', 'text', 'tool-call']]);
  });

  it('treats whitespace-only text as empty when finding an orphaned thinking step', async () => {
    const args = argsFor(list => {
      list.add([createUserMessage('weather?')], 'input');
      list.add(
        [
          assistant('msg-a', [
            { type: 'step-start' },
            reasoning('SIG_A'),
            { type: 'text', text: '\n\n' },
            { type: 'step-start' },
            reasoning('SIG_B'),
            { type: 'text', text: 'Done' },
          ]),
        ],
        'memory',
      );
    });

    expect(await new ProviderHistoryCompat().processAPIError(args)).toEqual({ retry: true });
    expect(assistantPromptShapes(args.messageList)).toEqual([['reasoning:SIG_B', 'text']]);
  });

  it('finds the orphaned thinking step after a tool part when its step-start marker is missing', async () => {
    const args = argsFor(list => {
      list.add([createUserMessage('weather?')], 'input');
      list.add(
        [
          assistant('msg-a', [
            reasoning('SIG_0'),
            toolInvocation('call-0', 'lookupWeather'),
            reasoning('SIG_A'),
            { type: 'step-start' },
            reasoning('SIG_B'),
            { type: 'text', text: 'Done' },
          ]),
        ],
        'memory',
      );
    });
    expect(assistantPromptShapes(args.messageList)).toEqual([
      ['reasoning:SIG_0', 'tool-call'],
      ['reasoning:SIG_A'],
      ['reasoning:SIG_B', 'text'],
    ]);

    expect(await new ProviderHistoryCompat().processAPIError(args)).toEqual({ retry: true });
    expect(assistantPromptShapes(args.messageList)).toEqual([
      ['reasoning:SIG_0', 'tool-call'],
      ['reasoning:SIG_B', 'text'],
    ]);
  });

  it('drops a trailing thinking-only step when the next stored message is also from the assistant', async () => {
    const args = argsFor(list => {
      list.add([createUserMessage('weather?')], 'input');
      list.add([assistant('msg-a', [{ type: 'step-start' }, reasoning('SIG_A')])], 'memory');
      list.add(
        [assistant('msg-b', [{ type: 'step-start' }, reasoning('SIG_B'), { type: 'text', text: 'Done' }])],
        'memory',
      );
    });

    expect(await new ProviderHistoryCompat().processAPIError(args)).toEqual({ retry: true });
    expect(JSON.stringify(args.messageList.get.all.aiV5.prompt())).not.toContain('SIG_A');
  });

  it('leaves healthy thinking steps alone and does not retry', async () => {
    const args = argsFor(list => {
      list.add([createUserMessage('weather?')], 'input');
      list.add(
        [
          assistant('msg-healthy', [
            { type: 'step-start' },
            reasoning('SIG_A'),
            toolInvocation('call-0', 'lookupWeather'),
            { type: 'step-start' },
            reasoning('SIG_B'),
            { type: 'text', text: 'Done' },
          ]),
        ],
        'memory',
      );
      list.add([createUserMessage('thanks')], 'input');
    });
    const before = JSON.stringify(args.messageList.get.all.db());

    expect(await new ProviderHistoryCompat().processAPIError(args)).toBeUndefined();
    expect(JSON.stringify(args.messageList.get.all.db())).toBe(before);
  });

  it('keeps a thinking-only step at the end of the conversation', async () => {
    const args = argsFor(list => {
      list.add([createUserMessage('weather?')], 'input');
      list.add([assistant('msg-a', [{ type: 'step-start' }, reasoning('SIG_A')])], 'memory');
      list.add([createUserMessage('still there?')], 'input');
    });

    expect(await new ProviderHistoryCompat().processAPIError(args)).toBeUndefined();
  });

  it('does not fire on other errors', async () => {
    const args = argsFor(
      list => {
        list.add([createUserMessage('weather?')], 'input');
        list.add([corruptedAssistant()], 'memory');
      },
      { error: createRateLimitError() },
    );

    expect(await new ProviderHistoryCompat().processAPIError(args)).toBeUndefined();
    expect(JSON.stringify(args.messageList.get.all.db())).toContain('SIG_A');
  });
});

// ---------------------------------------------------------------------------
// anthropicToolIdFormat — preemptive (prompt-scoped) tool-ID repair
// ---------------------------------------------------------------------------

describe('anthropicToolIdFormat.applyToPrompt', () => {
  const ANTHROPIC_MODEL = { provider: 'anthropic.messages', modelId: 'claude-sonnet-4-5' };

  function promptWithToolPair(ids: { call: string; result?: string }): LanguageModelV2Prompt {
    return [
      { role: 'user', content: [{ type: 'text', text: 'search for this' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Searching.' },
          { type: 'tool-call', toolCallId: ids.call, toolName: 'search', input: { query: 'Mastra' } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: ids.result ?? ids.call,
            toolName: 'search',
            output: { type: 'text', value: 'result' },
          },
        ],
      },
    ];
  }

  const idsIn = (prompt: LanguageModelV2Prompt) =>
    prompt
      .flatMap(message => (message.content as any[]).map(part => (part as { toolCallId?: string }).toolCallId))
      .filter((id): id is string => typeof id === 'string');

  it('rewrites an invalid tool-call id for an Anthropic model and leaves valid ids alone', () => {
    const result = anthropicToolIdFormat.applyToPrompt!({
      prompt: promptWithToolPair({ call: 'call.abc:1' }),
      model: ANTHROPIC_MODEL,
    });

    expect(result).toBeDefined();
    expect(idsIn(result!)).toEqual(['call_abc_1', 'call_abc_1']);
  });

  it('preserves call/result pairing when rewriting', () => {
    const result = anthropicToolIdFormat.applyToPrompt!({
      prompt: promptWithToolPair({ call: 'call.abc:1' }),
      model: ANTHROPIC_MODEL,
    });

    const [callId, resultId] = idsIn(result!);
    expect(callId).toBe(resultId);
    expect(callId).toMatch(/^[a-zA-Z0-9_-]+$/);
  });

  it('returns undefined for a non-Anthropic model', () => {
    const result = anthropicToolIdFormat.applyToPrompt!({
      prompt: promptWithToolPair({ call: 'call.abc:1' }),
      model: 'openai/gpt-5',
    });

    expect(result).toBeUndefined();
  });

  it('returns undefined when every id is already valid', () => {
    const result = anthropicToolIdFormat.applyToPrompt!({
      prompt: promptWithToolPair({ call: 'call_abc_1' }),
      model: ANTHROPIC_MODEL,
    });

    expect(result).toBeUndefined();
  });

  it('does not mutate the prompt it receives', () => {
    const prompt = promptWithToolPair({ call: 'call.abc:1' });
    const before = structuredClone(prompt);

    const result = anthropicToolIdFormat.applyToPrompt!({ prompt, model: ANTHROPIC_MODEL });

    expect(result).not.toBe(prompt);
    expect(prompt).toEqual(before);
  });

  it('resolves collisions against ids already present, deterministically', () => {
    const prompt: LanguageModelV2Prompt = [
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'a.b', toolName: 'one', input: {} },
          { type: 'tool-call', toolCallId: 'a_b', toolName: 'two', input: {} },
        ],
      },
    ];

    const first = anthropicToolIdFormat.applyToPrompt!({ prompt, model: ANTHROPIC_MODEL });
    const second = anthropicToolIdFormat.applyToPrompt!({ prompt, model: ANTHROPIC_MODEL });

    const ids = idsIn(first!);
    // `a.b` sanitizes to `a_b`, which the prompt already claims, so it gets a suffix.
    expect(ids).toEqual(['a_b_2', 'a_b']);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
    // Same input, same output — no dependence on Set/Map iteration timing.
    expect(idsIn(second!)).toEqual(ids);
  });

  it('assigns distinct replacements when two calls share one invalid original id', () => {
    const prompt: LanguageModelV2Prompt = [
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'dup.id', toolName: 'one', input: {} }],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'dup.id', toolName: 'one', output: { type: 'text', value: 'first' } },
        ],
      },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'dup.id', toolName: 'two', input: {} }],
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'dup.id', toolName: 'two', output: { type: 'text', value: 'second' } },
        ],
      },
    ];

    const result = anthropicToolIdFormat.applyToPrompt!({ prompt, model: ANTHROPIC_MODEL });

    expect(result).toBeDefined();
    const [firstCall, firstResult, secondCall, secondResult] = idsIn(result!);
    // Every outbound tool_use.id is unique — Anthropic rejects duplicates.
    expect(new Set([firstCall, secondCall]).size).toBe(2);
    // Pairing is preserved: each result keeps the id of its call, in order.
    expect(firstResult).toBe(firstCall);
    expect(secondResult).toBe(secondCall);
    for (const id of [firstCall, firstResult, secondCall, secondResult]) {
      expect(id).toMatch(/^[a-zA-Z0-9_-]+$/);
    }
  });

  it('is reached through ProviderHistoryCompat.processLLMRequest', async () => {
    const handler = new ProviderHistoryCompat();

    const result = await handler.processLLMRequest(
      makeRequestArgs(promptWithToolPair({ call: 'call.abc:1' }), ANTHROPIC_MODEL),
    );

    expect(result).toEqual({ prompt: expect.any(Array) });
    expect(idsIn((result as { prompt: LanguageModelV2Prompt }).prompt)).toEqual(['call_abc_1', 'call_abc_1']);
  });

  it('keeps the reactive fix working for direct callers', () => {
    const messageList = new MessageList({ threadId: 'test-thread' });
    messageList.add([createAssistantMessageWithToolCall('call:abc.123', 'searchTool', { query: 'test' })], 'response');

    const changed = anthropicToolIdFormat.fix!(messageList.get.all.db());

    expect(changed).toBe(true);
    const ids = messageList.get.all
      .db()
      .flatMap(message => message.content?.parts ?? [])
      .filter(part => part.type === 'tool-invocation')
      .map(part => (part as any).toolInvocation.toolCallId);
    expect(ids).toEqual(['call_abc_123']);
  });
});

describe('anthropicToolIdFormat is prompt-scoped, not persisted', () => {
  it('leaves the ids in the message list untouched', async () => {
    const handler = new ProviderHistoryCompat();
    const messageList = new MessageList({ threadId: 'test-thread' });
    messageList.add([createUserMessage('search for this')], 'input');
    messageList.add([createAssistantMessageWithToolCall('call.abc:1', 'search', { query: 'Mastra' })], 'response');
    messageList.add([createUserMessage('thanks')], 'input');

    const result = await handler.processLLMRequest({
      ...makeRequestArgs(messageList.get.all.aiV5.prompt(), { provider: 'anthropic.messages' }),
      messageList,
    });

    expect(result).toEqual({ prompt: expect.any(Array) });

    const persistedIds = messageList.get.all
      .db()
      .flatMap(message => message.content?.parts ?? [])
      .filter(part => part.type === 'tool-invocation')
      .map(part => (part as any).toolInvocation.toolCallId);
    expect(persistedIds).toEqual(['call.abc:1']);
  });
});

describe('anthropicStripMismatchedThinking (#31812)', () => {
  const message =
    'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to "drop_block". The `tools` list differs from the one this block was created with.';

  function argsFor(errorMessage: string): ProcessAPIErrorArgs {
    const messageList = new MessageList({ threadId: 'test-thread' });
    messageList.add([createUserMessage('plan it')], 'input');
    const assistant = createAssistantMessageWithToolCall('call-1', 'submit_plan');
    messageList.add(
      [
        {
          ...assistant,
          content: {
            ...assistant.content,
            parts: [
              {
                type: 'reasoning' as const,
                reasoning: 'thinking',
                details: [{ type: 'text' as const, text: 'thinking', signature: 'SIGNED' }],
                providerMetadata: { anthropic: { signature: 'SIGNED' } },
              },
              ...assistant.content.parts,
            ],
          },
        },
      ],
      'memory',
    );
    return {
      error: new APICallError({
        message: errorMessage,
        url: 'https://api.anthropic.com/v1/messages',
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      }),
      messages: messageList.get.all.db(),
      messageList,
      stepNumber: 0,
      steps: [],
      state: {},
      retryCount: 0,
      abort: (() => {
        throw new Error('abort');
      }) as any,
    };
  }

  const assistantPartTypes = (args: ProcessAPIErrorArgs) =>
    args.messageList.get.all
      .db()
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.content.parts.map(part => part.type));

  it('drops the rejected thinking from the trailing assistant message and keeps its tool call', async () => {
    const args = argsFor(message);

    expect(await new ProviderHistoryCompat().processAPIError(args)).toEqual({ retry: true });
    expect(assistantPartTypes(args)).toEqual(['tool-invocation']);
  });

  it('keeps thinking on other signature errors', async () => {
    const args = argsFor('messages.1.content.0: Invalid `signature` in `thinking` block');

    expect(await new ProviderHistoryCompat().processAPIError(args)).toBeUndefined();
    expect(assistantPartTypes(args)).toEqual(['reasoning', 'tool-invocation']);
  });
});

describe('anthropicStripEmptySignedReasoningContent (reactive)', () => {
  const thinkingModifiedError = () => {
    const message =
      'messages.1.content.0: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified. These blocks must remain as they were in the original response.';
    return new APICallError({
      message,
      url: 'https://api.anthropic.com/v1/messages',
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }),
      isRetryable: false,
    });
  };

  const reasoning = (signature: string, text: string) => ({
    type: 'reasoning' as const,
    reasoning: text,
    details: text ? [{ type: 'text' as const, text, signature }] : [],
    providerMetadata: { anthropic: { signature } },
  });

  const assistant = (id: string, parts: MastraDBMessage['content']['parts']) => ({
    id,
    role: 'assistant' as const,
    createdAt: new Date(),
    content: { format: 2 as const, parts },
  });

  const signatures = (list: MessageList) =>
    list.get.all
      .db()
      .flatMap(m =>
        m.role === 'assistant'
          ? [
              m.content.parts
                .filter(p => p.type === 'reasoning')
                .map(p => (p as any).providerMetadata.anthropic.signature),
            ]
          : [],
      );

  function argsFor(build: (list: MessageList) => void) {
    const messageList = new MessageList({ threadId: 'test-thread' });
    build(messageList);
    return {
      error: thinkingModifiedError(),
      messages: messageList.get.all.db(),
      messageList,
      stepNumber: 0,
      steps: [],
      state: {},
      retryCount: 0,
      abort: (() => {
        throw new Error('abort');
      }) as any,
    } satisfies ProcessAPIErrorArgs;
  }

  it('repairs an orphaned thinking step without dropping a valid empty signed block from an earlier message', async () => {
    // Both rules match this 400 and the first one that changes history wins, so the orphaned-step
    // repair has to run first: otherwise the strip rule removes the valid Claude 5.x block, the retry
    // still fails on the orphaned step, and the retryCount guard turns it into a hard failure.
    const args = argsFor(list => {
      list.add([createUserMessage('q1')], 'input');
      list.add(
        [assistant('a1', [{ type: 'step-start' }, reasoning('VALID_EMPTY', ''), { type: 'text', text: 'one' }])],
        'memory',
      );
      list.add([createUserMessage('q2')], 'input');
      list.add(
        [
          assistant('a2', [
            { type: 'step-start' },
            reasoning('ORPHANED', 'lost step thinking'),
            { type: 'step-start' },
            reasoning('NEXT', 'next step thinking'),
            { type: 'text', text: 'two' },
          ]),
        ],
        'memory',
      );
    });

    const result = await new ProviderHistoryCompat().processAPIError(args);

    expect(result).toEqual({ retry: true });
    expect(signatures(args.messageList)).toEqual([['VALID_EMPTY'], ['NEXT']]);
  });

  it('recovers a history that needs both the orphaned-step repair and the empty-signed strip, within a bounded second pass', async () => {
    // One legacy thread can hold an orphaned thinking step and a corrupted empty signed block. They
    // raise the same 400, only the first repair that changes history runs per pass, so the retry
    // fails again and needs a second pass. The pass count stays bounded.
    const args = argsFor(list => {
      list.add([createUserMessage('q1')], 'input');
      list.add(
        [assistant('a1', [{ type: 'step-start' }, reasoning('LEGACY_EMPTY', ''), { type: 'text', text: 'one' }])],
        'memory',
      );
      list.add([createUserMessage('q2')], 'input');
      list.add(
        [
          assistant('a2', [
            { type: 'step-start' },
            reasoning('ORPHANED', 'lost step thinking'),
            { type: 'step-start' },
            reasoning('NEXT', 'next step thinking'),
            { type: 'text', text: 'two' },
          ]),
        ],
        'memory',
      );
    });
    const compat = new ProviderHistoryCompat();

    expect(await compat.processAPIError({ ...args, retryCount: 0 })).toEqual({ retry: true });
    expect(await compat.processAPIError({ ...args, retryCount: 1 })).toEqual({ retry: true });
    expect(signatures(args.messageList)).toEqual([[], ['NEXT']]);
    expect(await compat.processAPIError({ ...args, retryCount: 2 })).toBeUndefined();
  });

  it('drops legacy empty signed blocks from earlier messages after the 400, keeping valid ones and the trailing assistant', async () => {
    // Distinct timestamps fix the transcript order; messages stamped in one millisecond have no defined order.
    const start = Date.now();
    const at = <T extends object>(message: T, offset: number) => ({ ...message, createdAt: new Date(start + offset) });
    const args = argsFor(list => {
      list.add([at(createUserMessage('q1'), 0)], 'input');
      list.add(
        [
          at(
            assistant('a1', [
              { type: 'step-start' },
              reasoning('LEGACY', ''),
              reasoning('VALID', 'real thinking'),
              { type: 'text', text: 'one' },
            ]),
            1,
          ),
        ],
        'memory',
      );
      list.add([at(createUserMessage('q2'), 2)], 'input');
      list.add(
        [at(assistant('a2', [{ type: 'step-start' }, reasoning('TRAILING', ''), { type: 'text', text: 'two' }]), 3)],
        'memory',
      );
    });

    const result = await new ProviderHistoryCompat().processAPIError(args);

    expect(result).toEqual({ retry: true });
    expect(signatures(args.messageList)).toEqual([['VALID'], ['TRAILING']]);
  });

  it('does nothing when the history has no empty signed blocks', async () => {
    const args = argsFor(list => {
      list.add([createUserMessage('q1')], 'input');
      list.add(
        [assistant('a1', [{ type: 'step-start' }, reasoning('VALID', 'thinking'), { type: 'text', text: 'one' }])],
        'memory',
      );
    });

    expect(await new ProviderHistoryCompat().processAPIError(args)).toBeUndefined();
  });

  it('is not triggered by unrelated errors', async () => {
    const args = {
      ...argsFor(list => {
        list.add([createUserMessage('q1')], 'input');
        list.add([assistant('a1', [reasoning('LEGACY', ''), { type: 'text', text: 'one' }])], 'memory');
        list.add([createUserMessage('q2')], 'input');
      }),
      error: new Error('rate limited'),
    };

    expect(await new ProviderHistoryCompat().processAPIError(args)).toBeUndefined();
    expect(signatures(args.messageList)).toEqual([['LEGACY']]);
  });
});

describe('strip-foreign-provider-executed-tools reasoning-only turns (#33760)', () => {
  const reasoning = {
    type: 'reasoning' as const,
    text: '',
    providerOptions: { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'enc' } },
  };
  const prompt = [
    { role: 'user', content: [{ type: 'text', text: 'what is new?' }] },
    {
      role: 'assistant',
      content: [
        reasoning,
        {
          type: 'tool-call',
          toolCallId: 'ws_1',
          toolName: 'web_search',
          input: {},
          providerExecuted: true,
          providerOptions: { openai: { itemId: 'ws_1' } },
        },
        { type: 'tool-result', toolCallId: 'ws_1', toolName: 'web_search', output: { type: 'json', value: [] } },
      ],
    },
    { role: 'assistant', content: [reasoning, { type: 'text', text: 'Here it is.' }] },
    { role: 'user', content: [{ type: 'text', text: 'and now on Gemini?' }] },
  ] as any;

  it('drops a step left with only reasoning after its foreign hosted tool is stripped', () => {
    const out = new ProviderHistoryCompat().processLLMRequest({
      prompt,
      model: { provider: 'google.vertex.chat', modelId: 'gemini-2.5-pro' },
    } as any) as any;
    const roles = out.prompt.map((m: any) => [m.role, m.content.map((p: any) => p.type)]);
    expect(roles).toEqual([
      ['user', ['text']],
      ['assistant', ['reasoning', 'text']],
      ['user', ['text']],
    ]);
  });

  it('keeps a step whose surviving reasoning is signed by the destination provider', () => {
    const signed = { type: 'reasoning', text: 'thinking', providerOptions: { google: { thoughtSignature: 'sig' } } };
    const mixed = [prompt[0], { ...prompt[1], content: [signed, ...prompt[1].content.slice(1)] }, prompt[3]] as any;
    const out = new ProviderHistoryCompat().processLLMRequest({
      prompt: mixed,
      model: { provider: 'google.vertex.chat', modelId: 'gemini-2.5-pro' },
    } as any) as any;
    expect(out.prompt[1]).toMatchObject({ role: 'assistant', content: [signed] });
  });

  it('drops a step whose surviving Google reasoning is empty, since Google sends it as no part', () => {
    const signed = { type: 'reasoning', text: '', providerOptions: { google: { thoughtSignature: 'sig' } } };
    const mixed = [prompt[0], { ...prompt[1], content: [signed, ...prompt[1].content.slice(1)] }, prompt[3]] as any;
    const out = new ProviderHistoryCompat().processLLMRequest({
      prompt: mixed,
      model: { provider: 'google.vertex.chat', modelId: 'gemini-2.5-pro' },
    } as any) as any;
    expect(out.prompt.map((m: any) => m.role)).toEqual(['user', 'user']);
  });
});
