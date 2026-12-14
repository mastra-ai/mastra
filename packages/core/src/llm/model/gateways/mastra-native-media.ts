import type {
  LanguageModelV4CallOptions,
  LanguageModelV4FilePart,
  LanguageModelV4ToolResultOutput,
} from '@ai-sdk/provider-v7';
import { isDefaultGatewayWebSearchTool } from '../mastra-gateway-provider-tools.js';

export type GatewayObject = Record<string, unknown>;
export type GatewayContent = GatewayObject;
function record(value: unknown): GatewayObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as GatewayObject) : {};
}

export function gatewayCacheControl(options: LanguageModelV4CallOptions['providerOptions']): GatewayObject {
  const value =
    options?.anthropic?.cacheControl ?? options?.openrouter?.cacheControl ?? options?.mastraGateway?.cacheControl;
  return value ? { cache_control: value } : {};
}

/** Serialize a file once, in its owning content position. No content searches or deduplication. */
export function gatewayFile(part: LanguageModelV4FilePart, modelId: string): GatewayContent {
  const data = part.data;
  const filename = part.filename ? { filename: part.filename } : {};
  if (data.type === 'reference') {
    const owner = modelId.split('/')[0]!;
    const namespace = owner === 'x-ai' ? 'xai' : owner;
    const id =
      typeof data.reference === 'string'
        ? data.reference
        : (data.reference[namespace] ?? data.reference.mastraGateway ?? data.reference.openrouter);
    if (!id) throw new Error(`No gateway file reference for ${namespace}.`);
    return { type: 'file', file: { file_id: id, ...filename }, ...gatewayCacheControl(part.providerOptions) };
  }
  const payload =
    data.type === 'data' ? data.data : data.type === 'text' ? new TextEncoder().encode(data.text) : undefined;
  const bytes = typeof payload === 'string' ? payload : payload ? Buffer.from(payload).toString('base64') : undefined;
  const url = data.type === 'url' ? String(data.url) : `data:${part.mediaType};base64,${bytes}`;
  const caching = gatewayCacheControl(part.providerOptions);
  if (part.mediaType.startsWith('image/')) return { type: 'image_url', image_url: { url }, ...caching };
  if (part.mediaType.startsWith('audio/') && data.type !== 'url')
    return {
      type: 'input_audio',
      input_audio: { data: bytes, format: part.mediaType === 'audio/mpeg' ? 'mp3' : part.mediaType.split('/')[1] },
      ...caching,
    };
  if (part.mediaType.startsWith('video/')) return { type: 'video_url', video_url: { url }, ...caching };
  return { type: 'file', file: { file_data: url, ...filename }, ...caching };
}

export function gatewayResponseFile(part: LanguageModelV4FilePart, modelId: string): GatewayContent {
  const wire = gatewayFile(part, modelId);
  if (wire.type === 'image_url') return { type: 'input_image', image_url: record(wire.image_url).url };
  if (wire.type === 'video_url') return { type: 'input_video', video_url: record(wire.video_url).url };
  if (wire.type === 'input_audio') return wire;
  if (part.data.type === 'url') {
    const { file_data: _data, ...file } = record(wire.file);
    return { type: 'input_file', ...file, file_url: String(part.data.url) };
  }
  return { type: 'input_file', ...record(wire.file) };
}

export function gatewayToolOutput(
  output: LanguageModelV4ToolResultOutput,
  modelId: string,
  responses = false,
): string | GatewayContent[] {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return output.value;
    case 'json':
    case 'error-json':
      return JSON.stringify(output.value);
    case 'execution-denied':
      return output.reason ?? 'Tool execution denied.';
    case 'content':
      return output.value.map(part => {
        if (part.type === 'text') return { type: responses ? 'input_text' : 'text', text: part.text };
        if (part.type === 'file') return responses ? gatewayResponseFile(part, modelId) : gatewayFile(part, modelId);
        throw new Error(`The gateway cannot represent tool output ${part.type}.`);
      });
  }
}

export function gatewayProviderTool(
  tool: Extract<NonNullable<LanguageModelV4CallOptions['tools']>[number], { type: 'provider' }>,
): GatewayObject {
  if (isDefaultGatewayWebSearchTool(tool)) return { type: 'mastra:web_search' };
  if (tool.id.startsWith('openrouter.') || tool.id.startsWith('mastra.'))
    return { type: tool.id.replace('.', ':'), ...tool.args };
  throw new Error(`The gateway Chat API cannot represent provider tool ${tool.id}.`);
}
