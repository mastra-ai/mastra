import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4FilePart,
  SharedV4Warning,
} from '@ai-sdk/provider-v7';
import { isDefaultGatewayWebSearchTool, prepareToolsForMastraGateway } from '../mastra-gateway-provider-tools.js';
import { preserveCallerAnthropicBetas } from './mastra-adapters/anthropic.js';
import { prepareDeepSeekGatewayCall, deepseekGatewayRequest } from './mastra-adapters/deepseek.js';
import { xaiResponseStatus } from './mastra-adapters/xai.js';
import {
  gatewayCacheControl,
  gatewayFile,
  gatewayProviderTool,
  gatewayResponseFile,
  gatewayToolOutput,
} from './mastra-native-media.js';
import type { GatewayObject } from './mastra-native-media.js';
import { createGatewaySdkModel } from './mastra-native-model.js';
import type { GatewaySelection, GatewaySdkConfig, GatewayCallOptions, GatewaySdkModel } from './mastra-native-model.js';
import { GatewayReasoning } from './mastra-reasoning.js';

/** Leave supported file serialization to the SDK, including its native part options. */
function sdkAcceptsFile(selection: GatewaySelection, part: LanguageModelV4FilePart): boolean {
  if (selection.sdk === 'deepseek' || part.data.type === 'reference' || part.data.type === 'text') return false;
  if (part.mediaType.startsWith('image/')) return true;
  if (selection.api === 'chat')
    return (
      part.data.type === 'data' && ['application/pdf', 'audio/wav', 'audio/mp3', 'audio/mpeg'].includes(part.mediaType)
    );
  return part.mediaType === 'application/pdf' && (selection.sdk !== 'xai' || part.data.type === 'url');
}

/** Native SDKs own serialization; only gateway extensions need restoration. */
export function prepareNativeGatewayCall(
  selection: GatewaySelection,
  options: LanguageModelV4CallOptions,
): LanguageModelV4CallOptions {
  if (selection.sdk === 'openrouter') return options;
  if (selection.api === 'messages' || selection.api === 'generateContent') return options;
  if (selection.sdk === 'deepseek') options = prepareDeepSeekGatewayCall(options);
  return {
    ...options,
    ...(selection.api === 'chat'
      ? {
          tools: options.tools?.filter(tool => tool.type === 'function'),
        }
      : {}),
    prompt: options.prompt.map(message =>
      message.role === 'user'
        ? {
            ...message,
            // Restore unsupported gateway extensions in their original content positions.
            content: message.content.filter(part => part.type !== 'file' || sdkAcceptsFile(selection, part)),
          }
        : message,
    ),
  };
}

function object(value: unknown): GatewayObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Unexpected native SDK message shape.');
  return value as GatewayObject;
}

const commonSettings = {
  chat: {
    maxOutputTokens: 'max_tokens',
    temperature: 'temperature',
    topP: 'top_p',
    topK: 'top_k',
    presencePenalty: 'presence_penalty',
    frequencyPenalty: 'frequency_penalty',
    stopSequences: 'stop',
    seed: 'seed',
  },
  responses: {
    maxOutputTokens: 'max_output_tokens',
    temperature: 'temperature',
    topP: 'top_p',
    presencePenalty: 'presence_penalty',
    frequencyPenalty: 'frequency_penalty',
  },
  messages: {
    maxOutputTokens: 'max_tokens',
    temperature: 'temperature',
    topP: 'top_p',
    topK: 'top_k',
    stopSequences: 'stop_sequences',
  },
  generateContent: {
    maxOutputTokens: 'maxOutputTokens',
    temperature: 'temperature',
    topP: 'topP',
    topK: 'topK',
    presencePenalty: 'presencePenalty',
    frequencyPenalty: 'frequencyPenalty',
    stopSequences: 'stopSequences',
    seed: 'seed',
  },
} as const;

export function forwardedGatewaySettings(selection: GatewaySelection, options: LanguageModelV4CallOptions): string[] {
  return Object.keys(commonSettings[selection.api]).filter(
    key => options[key as keyof LanguageModelV4CallOptions] !== undefined,
  );
}

export function nativeGatewayRequest(
  selection: GatewaySelection,
  body: GatewayObject,
  options: LanguageModelV4CallOptions,
  modelId: string,
): GatewayObject {
  if (selection.sdk === 'openrouter') return body;
  const settings: GatewayObject = {};
  for (const [key, wire] of Object.entries(commonSettings[selection.api])) {
    const value = options[key as keyof LanguageModelV4CallOptions];
    if (value !== undefined) settings[wire] = value;
  }
  // The gateway validates its own model capabilities, including router-backed models.
  // Restore portable settings that native serializers omit based on direct-provider assumptions.
  if (selection.api === 'generateContent')
    return { ...body, generationConfig: { ...object(body.generationConfig ?? {}), ...settings } };
  body = { ...body, ...settings };
  if (selection.api === 'messages') return body;

  if (selection.api === 'chat') {
    const users = options.prompt.filter(message => message.role === 'user');
    const toolResults = options.prompt.flatMap(message =>
      message.role === 'tool' ? message.content.filter(part => part.type === 'tool-result') : [],
    );
    let userIndex = 0;
    const messages = Array.isArray(body.messages)
      ? body.messages.map(value => {
          const message = object(value);
          if (message.role === 'user') {
            const original = users[userIndex++];
            if (!original) throw new Error('Native SDK changed user-message ownership.');
            const serialized =
              typeof message.content === 'string'
                ? [{ type: 'text', text: message.content }]
                : Array.isArray(message.content)
                  ? message.content
                  : [];
            let index = 0;
            return {
              ...message,
              ...gatewayCacheControl(original.providerOptions),
              content: original.content.map(part => ({
                ...(part.type === 'file' && !sdkAcceptsFile(selection, part)
                  ? gatewayFile(part, modelId)
                  : object(serialized[index++])),
                ...gatewayCacheControl(part.providerOptions),
              })),
            };
          }
          if (message.role === 'tool') {
            const original = toolResults.find(part => part.toolCallId === message.tool_call_id);
            return original ? { ...message, content: gatewayToolOutput(original.output, modelId) } : message;
          }
          return message;
        })
      : body.messages;
    const serializedTools = Array.isArray(body.tools) ? body.tools : [];
    const tools = options.tools?.map(tool => {
      if (tool.type !== 'function') return gatewayProviderTool(tool);
      const serialized = object(serializedTools.find(value => object(object(value).function).name === tool.name));
      return {
        ...serialized,
        function: { ...object(serialized.function), ...(tool.strict !== undefined ? { strict: tool.strict } : {}) },
      };
    });
    const result: GatewayObject = {
      ...body,
      messages,
      tools,
      ...(body.stream ? { stream_options: { include_usage: true } } : {}),
    };
    if (result.max_tokens !== undefined) delete result.max_completion_tokens;
    return selection.sdk === 'deepseek' ? deepseekGatewayRequest(result, options) : result;
  }
  if (!Array.isArray(body.input)) throw new Error('Unexpected native Responses input shape.');
  const users = options.prompt.filter(message => message.role === 'user');
  const results = options.prompt.flatMap(message =>
    message.role === 'tool' ? message.content.filter(part => part.type === 'tool-result') : [],
  );
  let userIndex = 0;
  const input = body.input.map(value => {
    const item = object(value);
    if (item.role === 'user') {
      const original = users[userIndex++];
      if (!original) throw new Error('Native SDK changed user-message ownership.');
      const serialized = Array.isArray(item.content) ? item.content : [];
      let index = 0;
      return {
        ...item,
        content: original.content.map(part => {
          if (part.type === 'file' && !sdkAcceptsFile(selection, part)) return gatewayResponseFile(part, modelId);
          const value = object(serialized[index++]);
          // Responses SDKs omit filenames for remote documents, which the gateway can preserve.
          return part.type === 'file' && part.filename && value.type === 'input_file'
            ? { ...value, filename: part.filename }
            : value;
        }),
      };
    }
    if (item.type === 'function_call_output') {
      const result = results.find(part => part.toolCallId === item.call_id);
      return result ? { ...item, output: gatewayToolOutput(result.output, modelId, true) } : item;
    }
    return item;
  });
  if (userIndex !== users.length) throw new Error('Native SDK dropped a user message.');
  return { ...body, input };
}

/** Chat reasoning has a common gateway spelling; native OpenAI/DeepSeek decoders differ. */
export async function nativeGatewayResponse(
  response: Response,
  selection: GatewaySelection,
  capture?: GatewayReasoning,
): Promise<Response> {
  const xaiResponses = selection.api === 'responses' && selection.sdk === 'xai';
  if ((!xaiResponses && selection.api !== 'chat') || selection.sdk === 'openrouter' || !response.body || !response.ok)
    return response;
  const map = xaiResponses
    ? xaiResponseStatus
    : (value: GatewayObject) => ({
        ...value,
        choices: Array.isArray(value.choices)
          ? value.choices.map(raw => {
              const choice = object(raw);
              const key = choice.delta ? 'delta' : 'message';
              if (!choice[key]) return choice;
              const part = object(choice[key]);
              const reasoning = part.reasoning_content ?? part.reasoning;
              if (typeof reasoning === 'string') capture?.write(reasoning);
              if (Array.isArray(part.annotations))
                for (const annotation of part.annotations) {
                  const value = object(annotation);
                  capture?.source(object(value.url_citation ?? value));
                }
              return {
                ...choice,
                [key]: { ...part, ...(typeof reasoning === 'string' ? { reasoning_content: reasoning } : {}) },
              };
            })
          : value.choices,
      });
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  const init = { status: response.status, statusText: response.statusText, headers };
  if (headers.get('content-type')?.includes('application/json'))
    return new Response(JSON.stringify(map(object(await response.json()))), init);
  if (!headers.get('content-type')?.includes('text/event-stream')) return response;
  // This adapter only changes complete JSON event payloads. Parsing and UTF-8 framing use the shared SDK utility.
  const { createEventSourceResponseHandler, zodSchema } = await import('@ai-sdk/provider-utils-v7');
  const { z } = await import('zod/v4');
  const decoded = await createEventSourceResponseHandler(zodSchema(z.record(z.string(), z.unknown())))({
    response,
    url: '',
    requestBodyValues: undefined,
  });
  const encoder = new TextEncoder();
  return new Response(
    decoded.value.pipeThrough(
      new TransformStream({
        async transform(chunk, controller) {
          if (!chunk.success) throw chunk.error;
          const value = map(chunk.value);
          await capture?.waitForDrain();
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
        },
        flush(controller) {
          if (!xaiResponses) controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        },
      }),
    ),
    init,
  );
}

type GatewayRequestContext = { body?: string; forwardedSettings?: string[] };
function gatewayResult<T extends { request?: { body?: unknown } }>(result: T, context: GatewayRequestContext) {
  return context.body ? { ...result, request: { ...result.request, body: context.body } } : result;
}
function gatewayWarnings(warnings: SharedV4Warning[], context: GatewayRequestContext): SharedV4Warning[] {
  return warnings.filter(
    warning => warning.type !== 'unsupported' || !context.forwardedSettings?.includes(warning.feature),
  );
}

/** The selected provider stays fixed. The existing router owns SDK-version conversion. */
export function createNativeGatewayModel(
  selection: GatewaySelection,
  config: GatewaySdkConfig,
  fullModelId: string,
): LanguageModelV4 {
  const modelId = fullModelId.slice(fullModelId.indexOf('/') + 1);
  const createModel = (
    selection: GatewaySelection,
    options?: GatewayCallOptions,
    capture?: GatewayReasoning,
    context?: GatewayRequestContext,
  ): GatewaySdkModel => {
    const customFetch = config.fetch;
    return createGatewaySdkModel(
      selection,
      {
        ...config,
        fetch: async (_input, init) => {
          const requestHeaders = new Headers(init?.headers);
          if (selection.api === 'messages') preserveCallerAnthropicBetas(requestHeaders, config.headers, options);
          let body = init?.body;
          if (typeof body === 'string') {
            let json = JSON.parse(body);
            if (selection.api !== 'generateContent') json.model = fullModelId;
            if (options) {
              json = nativeGatewayRequest(selection, json, options, fullModelId);
              if (context) context.forwardedSettings = forwardedGatewaySettings(selection, options);
            }
            body = JSON.stringify(json);
            if (context) context.body = body;
          }
          const target =
            selection.api === 'generateContent'
              ? _input instanceof Request
                ? _input.url
                : String(_input)
              : `${config.baseURL}/${selection.api === 'chat' ? 'chat/completions' : selection.api}`;
          const response = await (customFetch ?? fetch)(target, { ...init, headers: requestHeaders, body });
          return nativeGatewayResponse(response, selection, capture);
        },
      },
      modelId,
    );
  };
  const prepare = (selection: GatewaySelection, options: GatewayCallOptions): GatewayCallOptions => {
    options = prepareNativeGatewayCall(selection, options);
    if (selection.sdk === 'openrouter' || selection.api === 'generateContent') return options;
    if (selection.api === 'chat') {
      const prepared = prepareToolsForMastraGateway(options, `mastra/${fullModelId}`);
      return { ...prepared, tools: prepared.tools?.filter(tool => tool.type === 'function') };
    }
    options = {
      ...options,
      tools: options.tools?.map(tool =>
        tool.type === 'provider' && isDefaultGatewayWebSearchTool(tool)
          ? {
              ...tool,
              id:
                selection.api === 'messages'
                  ? 'anthropic.web_search_20250305'
                  : selection.sdk === 'xai'
                    ? 'xai.web_search'
                    : 'openai.web_search',
            }
          : tool,
      ),
    };
    if (selection.api !== 'responses') return options;
    const namespace = selection.sdk === 'xai' ? 'xai' : 'openai';
    return {
      ...options,
      providerOptions: {
        ...options.providerOptions,
        [namespace]: {
          store: false,
          ...(selection.sdk === 'openai' && options.providerOptions?.[namespace]?.reasoningEffort
            ? { forceReasoning: true }
            : {}),
          ...options.providerOptions?.[namespace],
        },
      },
    };
  };

  const model = createModel(selection);
  const captureForCall = () =>
    selection.api === 'chat' ? new GatewayReasoning(selection.sdk === 'openai') : undefined;
  model.doGenerate = async options => {
    const capture = captureForCall();
    const context: GatewayRequestContext = {};
    const result = await createModel(selection, options, capture, context).doGenerate(prepare(selection, options));
    return gatewayResult(
      { ...(capture?.generate(result) ?? result), warnings: gatewayWarnings(result.warnings, context) },
      context,
    );
  };
  model.doStream = async options => {
    const capture = captureForCall();
    const context: GatewayRequestContext = {};
    const result = await createModel(selection, options, capture, context).doStream(prepare(selection, options));
    return {
      ...gatewayResult(result, context),
      stream: (capture ? capture.stream(result.stream) : result.stream).pipeThrough(
        new TransformStream({
          transform(part, controller) {
            controller.enqueue(
              part.type === 'stream-start' ? { ...part, warnings: gatewayWarnings(part.warnings, context) } : part,
            );
          },
        }),
      ),
    };
  };
  return model;
}
