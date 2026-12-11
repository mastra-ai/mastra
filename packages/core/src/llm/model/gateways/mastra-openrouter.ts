import type { JSONObject, LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider-v6';
import { createOpenRouter } from '@openrouter/ai-sdk-provider-v6';
import { markMastraGatewayChatModel, prepareToolsForMastraGateway } from '../mastra-gateway-provider-tools.js';
import type { GatewaySdkConfig } from './mastra-model.js';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as ObjectValue) : {};
const audioTypes: Record<string, string> = {
  wav: 'audio/wav',
  pcm16: 'audio/pcm',
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  opus: 'audio/ogg',
  aac: 'audio/aac',
};
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const isReference = (part: { type: string; data?: unknown }) =>
  part.type === 'file' && object(part.data).type === 'reference';

function restoreGatewayMedia(body: ObjectValue, options: LanguageModelV3CallOptions, modelId: string): void {
  if (!Array.isArray(body.messages)) return;
  const users = options.prompt.filter(message => message.role === 'user');
  const assistants = options.prompt.filter(message => message.role === 'assistant');
  let userIndex = 0;
  let assistantIndex = 0;
  body.messages = body.messages.map(value => {
    const message = object(value);
    if (message.role === 'assistant') {
      const original = assistants[assistantIndex++];
      const files = original?.content.filter(part => part.type === 'file') ?? [];
      if (!files.length) return message;
      const images: Array<{ type: 'image_url'; image_url: { url: string } }> = [];
      let audioId: string | undefined;
      for (const file of files) {
        if (file.mediaType.startsWith('image/')) {
          if (file.providerOptions?.anthropic?.cacheControl || file.providerOptions?.openrouter?.cacheControl)
            throw new Error('Gateway assistant image history cannot carry a per-image cache marker.');
          const data = file.data;
          const url =
            data instanceof URL
              ? String(data)
              : typeof data === 'string' && /^(https?:|data:image\/)/.test(data)
                ? data
                : `data:${file.mediaType};base64,${typeof data === 'string' ? data : Buffer.from(data).toString('base64')}`;
          images.push({ type: 'image_url', image_url: { url } });
        } else if (file.mediaType.startsWith('audio/')) {
          const audio = object(file.providerOptions?.mastraGateway?.audio ?? file.providerOptions?.openrouter?.audio);
          if (typeof audio.id !== 'string' || !audio.id)
            throw new Error('Gateway assistant audio history requires its provider audio ID.');
          audioId = audio.id;
        } else throw new Error(`The Gateway Chat API cannot replay assistant file ${file.mediaType}.`);
      }
      return { ...message, ...(images.length ? { images } : {}), ...(audioId ? { audio: { id: audioId } } : {}) };
    }
    if (message.role !== 'user') return message;
    const original = users[userIndex++];
    if (!original?.content.some(isReference)) return message;
    const serialized =
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : Array.isArray(message.content)
          ? message.content
          : [];
    let index = 0;
    return {
      ...message,
      content: original.content.map(part => {
        if (part.type !== 'file' || !isReference(part)) return serialized[index++];
        const reference = object(part.data).reference;
        const owner = modelId.split('/')[0]!;
        const namespace = owner === 'x-ai' ? 'xai' : owner;
        const id =
          typeof reference === 'string'
            ? reference
            : (object(reference)[namespace] ?? object(reference).openrouter ?? object(reference).mastraGateway);
        if (typeof id !== 'string' || !id) throw new Error(`No gateway file reference for ${namespace}.`);
        const cache = part.providerOptions?.anthropic?.cacheControl ?? part.providerOptions?.openrouter?.cacheControl;
        return {
          type: 'file',
          file: { file_id: id, ...('filename' in part && part.filename ? { filename: part.filename } : {}) },
          ...(cache ? { cache_control: cache } : {}),
        };
      }),
    };
  });
}

function audioFile(audio: ObjectValue, options: LanguageModelV3CallOptions) {
  if (typeof audio.data !== 'string') return undefined;
  const format = object(options.providerOptions?.openrouter?.audio).format;
  return {
    type: 'file' as const,
    mediaType: audioTypes[String(format)] ?? 'application/octet-stream',
    data: audio.data,
    providerMetadata: { mastraGateway: { audio: audio as JSONObject } },
  };
}

function openRouterOptions(options: LanguageModelV3CallOptions['providerOptions']) {
  return options?.mastraGateway
    ? { ...options, openrouter: { ...options.openrouter, ...options.mastraGateway } }
    : options;
}

/** Keep the SDK's framing and decoder, preserving gateway fields it otherwise omits. */
export function createGatewayOpenRouterModel(config: GatewaySdkConfig, modelId: string): LanguageModelV3 {
  const prepare = (options: LanguageModelV3CallOptions): LanguageModelV3CallOptions => {
    const prepared = prepareToolsForMastraGateway(
      { ...options, providerOptions: openRouterOptions(options.providerOptions) },
      `mastra/${modelId}`,
    );
    return {
      ...prepared,
      // Only metadata and reference-file filtering change; preserve the per-role prompt union.
      prompt: prepared.prompt.map(message => ({
        ...message,
        providerOptions: openRouterOptions(message.providerOptions),
        ...(Array.isArray(message.content)
          ? {
              content: message.content
                .filter(part => message.role !== 'user' || !isReference(part))
                .map(part => ({ ...part, providerOptions: openRouterOptions(part.providerOptions) })),
            }
          : {}),
      })) as LanguageModelV3CallOptions['prompt'],
    };
  };
  const create = (options?: LanguageModelV3CallOptions, capture?: { body?: string }) =>
    createOpenRouter({
      ...config,
      // This SDK setting requests the trailing usage frame; it does not preserve function.strict.
      compatibility: 'strict',
      fetch: async (input, init) => {
        if (options && typeof init?.body === 'string') {
          const body = JSON.parse(init.body) as ObjectValue;
          restoreGatewayMedia(body, options, modelId);
          if (Array.isArray(body.tools))
            body.tools = body.tools.map(value => {
              const tool = object(value);
              const fn = object(tool.function);
              const original = options.tools?.find(item => item.type === 'function' && item.name === fn.name);
              return original?.type === 'function' && original.strict !== undefined
                ? { ...tool, function: { ...fn, strict: original.strict } }
                : tool;
            });
          const wire = JSON.stringify(body);
          if (capture) capture.body = wire;
          init = { ...init, body: wire };
        }
        return (config.fetch ?? fetch)(input, init);
      },
    }).chat(modelId);

  const model = create();
  model.doGenerate = async options => {
    const prepared = prepare(options);
    const capture: { body?: string } = {};
    const result = await create(options, capture).doGenerate(prepared);
    const choices = object(result.response?.body).choices;
    const message = Array.isArray(choices) ? object(object(choices[0]).message) : {};
    const file = audioFile(object(message.audio), prepared);
    // The SDK prefers reasoning_details even when they contain only opaque state.
    const reasoning = message.reasoning ?? message.reasoning_content;
    const visible =
      typeof reasoning === 'string' && !result.content.some(part => part.type === 'reasoning' && part.text)
        ? [{ type: 'reasoning' as const, text: reasoning }]
        : [];
    return {
      ...result,
      content: [...visible, ...result.content, ...(file ? [file] : [])],
      request: { ...result.request, body: capture.body ?? result.request?.body },
    };
  };
  model.doStream = async options => {
    const prepared = prepare(options);
    const capture: { body?: string } = {};
    const result = await create(options, capture).doStream({ ...prepared, includeRawChunks: true });
    const audio: ObjectValue = {};
    const chunks: Buffer[] = [];
    let bytes = 0;
    let finished = false;
    let reasoningOpen = false;
    let textStarted = false;
    let reasoningId = '';
    const details: JSONObject[] = [];
    return {
      ...result,
      request: { ...result.request, body: capture.body ?? result.request?.body },
      stream: result.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            // SDK and recovered text share a span so history retains supplier order.
            const startReasoning = () => {
              if (reasoningOpen) return;
              reasoningId = crypto.randomUUID();
              reasoningOpen = true;
              controller.enqueue({
                ...(part.type === 'reasoning-start' ? part : {}),
                type: 'reasoning-start',
                id: reasoningId,
              });
            };
            if (part.type === 'raw') {
              const choices = object(part.rawValue).choices;
              for (const value of Array.isArray(choices) ? choices : []) {
                const choice = object(value);
                if (typeof choice.finish_reason === 'string') finished = true;
                const delta = object(choice.delta);
                const saved = Array.isArray(delta.reasoning_details) ? delta.reasoning_details : [];
                details.push(...saved.map(value => object(value) as JSONObject));
                const sdkEmitsReasoning =
                  !textStarted &&
                  (saved.length
                    ? saved.some(value => {
                        const detail = object(value);
                        return (
                          (detail.type === 'reasoning.text' && typeof detail.text === 'string' && !!detail.text) ||
                          (detail.type === 'reasoning.summary' &&
                            typeof detail.summary === 'string' &&
                            !!detail.summary)
                        );
                      })
                    : typeof delta.reasoning === 'string');
                const reasoning = delta.reasoning ?? delta.reasoning_content;
                if (typeof reasoning === 'string' && reasoning && !sdkEmitsReasoning) {
                  startReasoning();
                  controller.enqueue({ type: 'reasoning-delta', id: reasoningId, delta: reasoning });
                }
                const { data, transcript, ...metadata } = object(delta.audio);
                Object.assign(audio, metadata);
                if (typeof transcript === 'string') audio.transcript = String(audio.transcript ?? '') + transcript;
                if (typeof data === 'string') {
                  const chunk = Buffer.from(data, 'base64');
                  bytes += chunk.length;
                  if (bytes > MAX_AUDIO_BYTES) throw new Error('Generated gateway audio exceeds 32 MiB.');
                  chunks.push(chunk);
                }
              }
              if (options.includeRawChunks) controller.enqueue(part);
              return;
            }
            if (part.type === 'reasoning-start' || part.type === 'reasoning-delta') {
              startReasoning();
              if (part.type === 'reasoning-delta') controller.enqueue({ ...part, id: reasoningId });
              return;
            }
            if (part.type === 'text-start') textStarted = true;
            if (
              reasoningOpen &&
              ['text-start', 'tool-input-start', 'reasoning-end', 'finish', 'error'].includes(part.type)
            ) {
              const metadata = part.type === 'reasoning-end' ? part.providerMetadata : undefined;
              controller.enqueue({
                type: 'reasoning-end',
                id: reasoningId,
                providerMetadata: {
                  ...metadata,
                  openrouter: {
                    ...metadata?.openrouter,
                    // Signed blocks must retain the SDK's assembled text, not raw fragments.
                    reasoning_details: metadata?.openrouter?.reasoning_details ?? details,
                  },
                },
              });
              reasoningOpen = false;
            }
            if (part.type === 'reasoning-end') return;
            if (part.type === 'finish') {
              if (chunks.length && part.finishReason.unified !== 'error') {
                const file = audioFile({ ...audio, data: Buffer.concat(chunks).toString('base64') }, prepared);
                if (file) controller.enqueue(file);
              }
              if (!finished && part.finishReason.unified !== 'error')
                part = { ...part, finishReason: { unified: 'interrupted', raw: part.finishReason.raw } };
            }
            controller.enqueue(part);
          },
        }),
      ),
    };
  };
  return markMastraGatewayChatModel(model);
}
