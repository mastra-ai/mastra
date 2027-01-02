import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { MastraDBMessage } from '@mastra/core/agent';
import type { MastraToolInvocation } from '@mastra/core/agent/message-list';
import type { TokenEstimator } from '@mastra/core/memory';
import { estimateTokenCount } from 'tokenx';

import { countPdfPages } from './count-pdf-pages';
import { measureImageBuffer } from './measure-image-buffer';
import {
  resolveToolResultValue,
  serializeToolResultForTokenCounting,
  toolErrorTextToString,
} from './tool-result-helpers';

type TokenEstimateCacheEntry = {
  v: number;
  source: string;
  key: string;
  tokens: number;
};

export type TokenCounterModelContext = {
  provider?: string;
  modelId?: string;
};

export type TokenCountingApiKeys = {
  openai?: string;
  anthropic?: string;
  google?: string;
};

type TokenCounterOptions = {
  tokenEstimator?: TokenEstimator;
  model?: string | TokenCounterModelContext;
  /** Keys for provider token-count endpoints. A key set here is used instead of the provider's env var. */
  apiKeys?: TokenCountingApiKeys;
};

type ImageTokenDetail = 'low' | 'high' | 'auto';

type ImageTokenEstimatorConfig = {
  baseTokens: number;
  tileTokens: number;
  fallbackTiles: number;
};

type GoogleMediaResolution = 'low' | 'medium' | 'high' | 'ultra_high' | 'unspecified';

type ImageTokenEstimate = {
  tokens: number;
  cachePayload: string;
};

const IMAGE_FILE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'tiff',
  'tif',
  'heic',
  'heif',
  'avif',
]);

const TOKEN_ESTIMATE_CACHE_VERSION = 9;

/**
 * Cache `source` marker for token estimates supplied by the caller via
 * `part.providerMetadata.mastra.tokenEstimate`. Pipelines that strip the real
 * binary payload before persistence (e.g. uploading files to cloud storage and
 * leaving only a reference token in `data`) cannot rely on the on-device file
 * size, so they can stamp an authoritative estimate here. Entries marked with
 * this source survive cache-version rotations and are honored ahead of
 * provider fetches and the default descriptor estimator.
 */
const CLIENT_TOKEN_ESTIMATE_SOURCE = 'client';

const DEFAULT_IMAGE_ESTIMATOR: ImageTokenEstimatorConfig = {
  baseTokens: 85,
  tileTokens: 170,
  fallbackTiles: 4,
};

const GOOGLE_LEGACY_IMAGE_TOKENS_PER_TILE = 258;
const GOOGLE_GEMINI_3_IMAGE_TOKENS_BY_RESOLUTION: Record<GoogleMediaResolution, number> = {
  low: 280,
  medium: 560,
  high: 1120,
  ultra_high: 2240,
  unspecified: 1120,
};

const ANTHROPIC_IMAGE_TOKENS_PER_PIXEL = 1 / 750;
const ANTHROPIC_IMAGE_MAX_LONG_EDGE = 1568;

const GOOGLE_MEDIA_RESOLUTION_VALUES = new Set<GoogleMediaResolution>([
  'low',
  'medium',
  'high',
  'ultra_high',
  'unspecified',
]);

const ATTACHMENT_COUNT_TIMEOUT_MS = 20_000;
const REMOTE_IMAGE_PROBE_TIMEOUT_MS = 2_500;
const PROVIDER_API_KEY_ENV_VARS: Record<string, string[]> = {
  openai: ['OPENAI_API_KEY'],
  google: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
};

type CacheablePart = any;

type MastraTokenEstimateMetadata = {
  mastra?: {
    tokenEstimate?: unknown;
    imageDimensions?: { width?: number; height?: number };
    pdfPageCount?: number | null;
  };
};

type PartWithMastraMetadata = {
  providerMetadata?: MastraTokenEstimateMetadata & Record<string, unknown>;
};

type ContentWithMastraMetadata = {
  metadata?: MastraTokenEstimateMetadata & Record<string, unknown>;
};

type MessageWithMastraMetadata = {
  metadata?: MastraTokenEstimateMetadata & Record<string, unknown>;
};

function getPartMastraMetadata(part: CacheablePart): MastraTokenEstimateMetadata['mastra'] | undefined {
  return (part as PartWithMastraMetadata).providerMetadata?.mastra;
}

function ensurePartMastraMetadata(part: CacheablePart): NonNullable<MastraTokenEstimateMetadata['mastra']> {
  const typedPart = part as PartWithMastraMetadata;
  typedPart.providerMetadata ??= {};
  typedPart.providerMetadata.mastra ??= {};
  return typedPart.providerMetadata.mastra;
}

function getContentMastraMetadata(content: unknown): MastraTokenEstimateMetadata['mastra'] | undefined {
  if (!content || typeof content !== 'object') {
    return undefined;
  }

  return (content as ContentWithMastraMetadata).metadata?.mastra;
}

function ensureContentMastraMetadata(content: unknown): NonNullable<MastraTokenEstimateMetadata['mastra']> | undefined {
  if (!content || typeof content !== 'object') {
    return undefined;
  }

  const typedContent = content as ContentWithMastraMetadata;
  typedContent.metadata ??= {};
  typedContent.metadata.mastra ??= {};
  return typedContent.metadata.mastra;
}

function getMessageMastraMetadata(message: MastraDBMessage): MastraTokenEstimateMetadata['mastra'] | undefined {
  return (message as MessageWithMastraMetadata).metadata?.mastra;
}

function ensureMessageMastraMetadata(message: MastraDBMessage): NonNullable<MastraTokenEstimateMetadata['mastra']> {
  const typedMessage = message as MessageWithMastraMetadata;
  typedMessage.metadata ??= {};
  typedMessage.metadata.mastra ??= {};
  return typedMessage.metadata.mastra;
}

function buildEstimateKey(kind: string, text: string): string {
  const payloadHash = createHash('sha256').update(text).digest('hex');
  return `${kind}:${payloadHash}`;
}

const warnedEstimators = new Set<string>();

const ATTACHMENT_CONTENT_PART_TYPES = new Set(['image', 'image-data', 'media', 'audio', 'file-data']);

/** Mirrors the parts countMultimodalToolResultContent counts as attachments. */
function isAttachmentContentPart(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const contentPart = item as Record<string, unknown>;
  return ATTACHMENT_CONTENT_PART_TYPES.has(contentPart.type as string) && typeof contentPart.data === 'string';
}

function isTokenEstimateEntry(value: unknown): value is TokenEstimateCacheEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<TokenEstimateCacheEntry>;
  return (
    typeof entry.v === 'number' &&
    typeof entry.source === 'string' &&
    typeof entry.key === 'string' &&
    typeof entry.tokens === 'number'
  );
}

function getCacheEntry(cache: unknown, key: string): TokenEstimateCacheEntry | undefined {
  if (!cache || typeof cache !== 'object') return undefined;
  if (isTokenEstimateEntry(cache)) {
    return cache.key === key ? cache : undefined;
  }

  const keyedEntry = (cache as Record<string, unknown>)[key];
  return isTokenEstimateEntry(keyedEntry) ? keyedEntry : undefined;
}

function mergeCacheEntry(
  cache: unknown,
  key: string,
  entry: TokenEstimateCacheEntry,
): TokenEstimateCacheEntry | Record<string, TokenEstimateCacheEntry> {
  if (isTokenEstimateEntry(cache)) {
    if (cache.key === key) {
      return entry;
    }

    return {
      [cache.key]: cache,
      [key]: entry,
    };
  }

  if (cache && typeof cache === 'object') {
    return {
      ...(cache as Record<string, TokenEstimateCacheEntry>),
      [key]: entry,
    };
  }

  return entry;
}

function getPartCacheEntry(part: CacheablePart, key: string): TokenEstimateCacheEntry | undefined {
  return getCacheEntry(getPartMastraMetadata(part)?.tokenEstimate, key);
}

/**
 * Parts this process gave a new stored count. A part loaded from storage with its count is never in here,
 * so a message holding one of these parts has a count storage does not have yet.
 */
const partsWithUnsavedCount = new WeakSet<object>();

/** Whether `part` gained a stored count in this process that has not been handed to a save yet. */
export function hasUnsavedTokenEstimate(part: unknown): boolean {
  return typeof part === 'object' && part !== null && partsWithUnsavedCount.has(part);
}

/** Note that `part`'s count is on its way to storage, so later steps do not save it again. */
export function markTokenEstimateSaved(part: unknown): void {
  if (typeof part === 'object' && part !== null) partsWithUnsavedCount.delete(part);
}

const partCountMemo = new WeakMap<
  object,
  Map<string, { owner: TokenCounter; refs: readonly unknown[]; tokens: number }>
>();

function setPartCacheEntry(part: CacheablePart, key: string, entry: TokenEstimateCacheEntry): void {
  const mastraMetadata = ensurePartMastraMetadata(part);
  mastraMetadata.tokenEstimate = mergeCacheEntry(mastraMetadata.tokenEstimate, key, entry);
  partsWithUnsavedCount.add(part);
}

/**
 * Extracts a caller-supplied token estimate stamped on a part via
 * `part.providerMetadata.mastra.tokenEstimate`. Used by pipelines that strip
 * the binary payload from file parts (e.g. cloud-storage references) and
 * therefore cannot rely on the on-device file size. Returns the entry only
 * when `source === 'client'` and `tokens` is a finite non-negative number.
 *
 * Public contract for callers:
 *   part.providerMetadata = {
 *     mastra: {
 *       tokenEstimate: { v: 0, source: 'client', key: 'client', tokens: N }
 *     }
 *   }
 */
function getClientPartTokenEstimate(part: CacheablePart): TokenEstimateCacheEntry | undefined {
  const cache = getPartMastraMetadata(part)?.tokenEstimate;
  if (!cache || typeof cache !== 'object') return undefined;

  const matches = (entry: unknown): entry is TokenEstimateCacheEntry =>
    isTokenEstimateEntry(entry) &&
    entry.source === CLIENT_TOKEN_ESTIMATE_SOURCE &&
    Number.isFinite(entry.tokens) &&
    entry.tokens >= 0;

  if (matches(cache)) return cache;

  for (const value of Object.values(cache as Record<string, unknown>)) {
    if (matches(value)) return value;
  }

  return undefined;
}

function getMessageCacheEntry(message: MastraDBMessage, key: string): TokenEstimateCacheEntry | undefined {
  const contentLevelEntry = getCacheEntry(getContentMastraMetadata(message.content)?.tokenEstimate, key);
  if (contentLevelEntry) return contentLevelEntry;

  return getCacheEntry(getMessageMastraMetadata(message)?.tokenEstimate, key);
}

function setMessageCacheEntry(message: MastraDBMessage, key: string, entry: TokenEstimateCacheEntry): void {
  const contentMastraMetadata = ensureContentMastraMetadata(message.content);
  if (contentMastraMetadata) {
    contentMastraMetadata.tokenEstimate = mergeCacheEntry(contentMastraMetadata.tokenEstimate, key, entry);
    return;
  }

  const messageMastraMetadata = ensureMessageMastraMetadata(message);
  messageMastraMetadata.tokenEstimate = mergeCacheEntry(messageMastraMetadata.tokenEstimate, key, entry);
}

function serializePartForTokenCounting(part: CacheablePart): string {
  const typedPart = part as PartWithMastraMetadata & Record<string, unknown>;
  const hasTokenEstimate = Boolean(typedPart.providerMetadata?.mastra?.tokenEstimate);
  if (!hasTokenEstimate) {
    return JSON.stringify(part);
  }

  const clonedPart: Record<string, any> = {
    ...typedPart,
    providerMetadata: {
      ...(typedPart.providerMetadata ?? {}),
      mastra: {
        ...(typedPart.providerMetadata?.mastra ?? {}),
      },
    },
  };

  delete clonedPart.providerMetadata.mastra.tokenEstimate;

  if (Object.keys(clonedPart.providerMetadata.mastra).length === 0) {
    delete clonedPart.providerMetadata.mastra;
  }

  if (Object.keys(clonedPart.providerMetadata).length === 0) {
    delete clonedPart.providerMetadata;
  }

  return JSON.stringify(clonedPart);
}

function getFilenameFromAttachmentData(data: unknown): string | undefined {
  const pathname =
    data instanceof URL
      ? data.pathname
      : typeof data === 'string' && isHttpUrlString(data)
        ? (() => {
            try {
              return new URL(data).pathname;
            } catch {
              return undefined;
            }
          })()
        : undefined;

  const filename = pathname?.split('/').filter(Boolean).pop();
  return filename ? decodeURIComponent(filename) : undefined;
}

function serializeNonImageFilePartForTokenCounting(part: CacheablePart): string {
  const filename = getObjectValue(part, 'filename');
  const inferredFilename = getFilenameFromAttachmentData(getObjectValue(part, 'data'));

  return JSON.stringify({
    type: 'file',
    mimeType: getObjectValue(part, 'mimeType') ?? null,
    filename: typeof filename === 'string' && filename.trim().length > 0 ? filename.trim() : (inferredFilename ?? null),
  });
}

function isValidCacheEntry(
  entry: TokenEstimateCacheEntry | undefined,
  expectedKey: string,
  expectedSource: string,
): entry is TokenEstimateCacheEntry {
  return Boolean(
    entry &&
    entry.v === TOKEN_ESTIMATE_CACHE_VERSION &&
    entry.source === expectedSource &&
    entry.key === expectedKey &&
    Number.isFinite(entry.tokens),
  );
}

// Shared across all TokenCounter instances on purpose: on async_hooks-based ALS (Node < 24), every
// AsyncLocalStorage that has run() is registered process-wide forever and taxes every async resource
// creation. A per-instance ALS therefore degrades CPU linearly when Memory/OM is constructed per request.
const modelContextStorage = new AsyncLocalStorage<ReadonlyMap<TokenCounter, ParsedModelContext | undefined>>();

// Gateways whose model IDs carry the real provider as the next segment, e.g. mastra/openai/gpt-5.
const PROVIDER_PREFIXED_GATEWAYS = new Set(['mastra', 'openrouter']);

/**
 * `gateway` is set when the model does not call its provider's own API: it was read from behind a
 * gateway prefix, routes through a gateway, or uses a custom endpoint. Local estimates use the real
 * provider; provider count endpoints are never called, since the user routed elsewhere.
 */
type ParsedModelContext = TokenCounterModelContext & { gateway?: string; model?: object };

function unwrapGatewayProvider(context: TokenCounterModelContext): ParsedModelContext {
  const { provider, modelId } = context;
  if (!provider || !modelId || !PROVIDER_PREFIXED_GATEWAYS.has(provider.toLowerCase())) return context;
  const slashIndex = modelId.indexOf('/');
  if (slashIndex <= 0 || slashIndex === modelId.length - 1) return context;
  return {
    provider: modelId.slice(0, slashIndex),
    modelId: modelId.slice(slashIndex + 1),
    gateway: provider.toLowerCase(),
  };
}

// Gateway ID of models that the model router sends straight to their provider.
const DIRECT_PROVIDER_GATEWAY_ID = 'models.dev';

/**
 * A model router instance (or OM's actor context holding one under `model`) names the gateway it
 * routes through. Any gateway other than direct provider routing must not reach provider count endpoints.
 */
function readRouterGatewayId(model: object): string | undefined {
  const routed = (model as { model?: unknown }).model;
  for (const candidate of [model, routed]) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const gatewayId = (candidate as { gatewayId?: unknown }).gatewayId;
    if (typeof gatewayId === 'string' && gatewayId) return gatewayId;
  }
  return undefined;
}

/**
 * A model router instance (or OM's actor context holding one under `model`) reports whether it calls
 * its provider's own API. False for a custom `url`, a `<PROVIDER>_BASE_URL` or a custom gateway.
 */
function readRouterCallsProviderDirectly(model: object): boolean | undefined {
  for (const candidate of [model, (model as { model?: unknown }).model]) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const callsDirectly = (candidate as { _callsProviderDirectly?: unknown })._callsProviderDirectly;
    if (typeof callsDirectly === 'function') return Boolean(callsDirectly.call(candidate));
  }
  return undefined;
}

// Marks a model routed to a custom endpoint, so no provider count endpoint is called for it.
const CUSTOM_ENDPOINT_GATEWAY = 'custom-endpoint';

/** The `<PROVIDER>_BASE_URL` override the model router would send this provider's calls to. */
function readProviderBaseUrlOverride(provider: string): string | undefined {
  return process.env[`${provider.toUpperCase().replace(/-/g, '_')}_BASE_URL`] || undefined;
}

function parseModelContext(model?: string | TokenCounterModelContext): ParsedModelContext | undefined {
  if (!model) return undefined;
  if (typeof model === 'object') {
    if (!model.provider && !model.modelId) return undefined;
    const context = unwrapGatewayProvider({ provider: model.provider, modelId: model.modelId });
    if (context.gateway) return context;
    const gatewayId = readRouterGatewayId(model)?.toLowerCase();
    if (gatewayId && gatewayId !== DIRECT_PROVIDER_GATEWAY_ID) {
      return { ...context, gateway: gatewayId };
    }
    if (readRouterCallsProviderDirectly(model) === false) {
      return { ...context, gateway: CUSTOM_ENDPOINT_GATEWAY };
    }
    return findProviderApiKeyResolver(model) ? { ...context, model } : context;
  }

  const slashIndex = model.indexOf('/');
  if (slashIndex === -1) {
    return { modelId: model };
  }

  return unwrapGatewayProvider({
    provider: model.slice(0, slashIndex),
    modelId: model.slice(slashIndex + 1),
  });
}

function normalizeImageDetail(detail: unknown): ImageTokenDetail {
  if (detail === 'low' || detail === 'high') return detail;
  return 'auto';
}

function getObjectValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  return (value as Record<string, unknown>)[key];
}

function resolveImageDetail(part: CacheablePart): ImageTokenDetail {
  const openAIProviderOptions = getObjectValue(getObjectValue(part, 'providerOptions'), 'openai');
  const openAIProviderMetadata = getObjectValue(getObjectValue(part, 'providerMetadata'), 'openai');
  const mastraMetadata = getObjectValue(getObjectValue(part, 'providerMetadata'), 'mastra');

  return normalizeImageDetail(
    getObjectValue(part, 'detail') ??
      getObjectValue(part, 'imageDetail') ??
      getObjectValue(openAIProviderOptions, 'detail') ??
      getObjectValue(openAIProviderOptions, 'imageDetail') ??
      getObjectValue(openAIProviderMetadata, 'detail') ??
      getObjectValue(openAIProviderMetadata, 'imageDetail') ??
      getObjectValue(mastraMetadata, 'imageDetail'),
  );
}

function normalizeGoogleMediaResolution(value: unknown): GoogleMediaResolution | undefined {
  return typeof value === 'string' && GOOGLE_MEDIA_RESOLUTION_VALUES.has(value as GoogleMediaResolution)
    ? (value as GoogleMediaResolution)
    : undefined;
}

function resolveGoogleMediaResolution(part: CacheablePart): GoogleMediaResolution {
  const providerOptions = getObjectValue(getObjectValue(part, 'providerOptions'), 'google');
  const providerMetadata = getObjectValue(getObjectValue(part, 'providerMetadata'), 'google');
  const mastraMetadata = getObjectValue(getObjectValue(part, 'providerMetadata'), 'mastra');

  return (
    normalizeGoogleMediaResolution(getObjectValue(part, 'mediaResolution')) ??
    normalizeGoogleMediaResolution(getObjectValue(providerOptions, 'mediaResolution')) ??
    normalizeGoogleMediaResolution(getObjectValue(providerMetadata, 'mediaResolution')) ??
    normalizeGoogleMediaResolution(getObjectValue(mastraMetadata, 'mediaResolution')) ??
    'unspecified'
  );
}

function getFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function isHttpUrlString(value: unknown): boolean {
  return typeof value === 'string' && /^https?:\/\//i.test(value);
}

function isLikelyFilesystemPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.includes('\\')
  );
}

function isLikelyBase64Content(value: string): boolean {
  if (value.length < 16 || value.length % 4 !== 0 || isLikelyFilesystemPath(value)) {
    return false;
  }

  // A character loop instead of a regex: unoptimized regex code (which V8 can fall back to in
  // long-running processes) runs out of stack on multi-megabyte payloads such as screenshots.
  let end = value.length;
  if (value.charCodeAt(end - 1) === 61 /* = */) end--;
  if (value.charCodeAt(end - 1) === 61 /* = */) end--;
  for (let i = 0; i < end; i++) {
    if (!isBase64Char(value.charCodeAt(i))) return false;
  }
  return end > 0;
}

function isBase64Char(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 43 || // +
    code === 47 // /
  );
}

/**
 * Decodes a stored attachment payload (data URI, raw base64, Buffer, or typed array) into bytes.
 * Returns undefined for remote URLs, filesystem paths, and anything that isn't a decodable payload.
 */
export function decodeImageBuffer(value: unknown): Buffer | undefined {
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return value;
  }

  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }

  if (value instanceof ArrayBuffer) {
    return Buffer.from(value);
  }

  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }

  if (typeof value !== 'string' || isHttpUrlString(value)) {
    return undefined;
  }

  if (value.startsWith('data:')) {
    const commaIndex = value.indexOf(',');
    if (commaIndex === -1) return undefined;

    const header = value.slice(0, commaIndex);
    const payload = value.slice(commaIndex + 1);
    if (/;base64/i.test(header)) {
      return Buffer.from(payload, 'base64');
    }

    return Buffer.from(decodeURIComponent(payload), 'utf8');
  }

  if (!isLikelyBase64Content(value)) {
    return undefined;
  }

  return Buffer.from(value, 'base64');
}

function persistImageDimensions(part: CacheablePart, dimensions: { width: number; height: number }): void {
  const mastraMetadata = ensurePartMastraMetadata(part);
  mastraMetadata.imageDimensions = dimensions;
}

function resolveHttpAssetUrl(value: unknown): string | undefined {
  if (value instanceof URL) {
    return value.toString();
  }

  if (typeof value === 'string' && isHttpUrlString(value)) {
    return value;
  }

  return undefined;
}

async function resolveImageDimensionsAsync(part: CacheablePart): Promise<{ width?: number; height?: number }> {
  const existing = resolveImageDimensions(part);
  if (existing.width && existing.height) {
    return existing;
  }

  const asset = getObjectValue(part, 'image') ?? getObjectValue(part, 'data');
  const url = resolveHttpAssetUrl(asset);
  if (!url) {
    return existing;
  }

  try {
    // Dynamic import avoids leaking probe-image-size into the public type surface.
    // Downstream packages resolve memory source files and lack the ambient d.ts.
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore TS7016 -- probe-image-size ships no types
    const mod = await import('probe-image-size');
    const probeImageSize: (src: string, opts?: Record<string, unknown>) => Promise<{ width: number; height: number }> =
      mod.default;
    const probed = await probeImageSize(url, {
      open_timeout: REMOTE_IMAGE_PROBE_TIMEOUT_MS,
      response_timeout: REMOTE_IMAGE_PROBE_TIMEOUT_MS,
      read_timeout: REMOTE_IMAGE_PROBE_TIMEOUT_MS,
      follow_max: 2,
    });
    const width = existing.width ?? getFiniteNumber(probed.width);
    const height = existing.height ?? getFiniteNumber(probed.height);

    if (!width || !height) {
      return existing;
    }

    const resolved = { width, height };
    persistImageDimensions(part, resolved);
    return resolved;
  } catch {
    return existing;
  }
}

function resolveImageDimensions(part: CacheablePart): { width?: number; height?: number } {
  const mastraMetadata = getObjectValue(getObjectValue(part, 'providerMetadata'), 'mastra');
  const dimensions = getObjectValue(mastraMetadata, 'imageDimensions');

  const width =
    getFiniteNumber(getObjectValue(part, 'width')) ??
    getFiniteNumber(getObjectValue(part, 'imageWidth')) ??
    getFiniteNumber(getObjectValue(dimensions, 'width'));
  const height =
    getFiniteNumber(getObjectValue(part, 'height')) ??
    getFiniteNumber(getObjectValue(part, 'imageHeight')) ??
    getFiniteNumber(getObjectValue(dimensions, 'height'));

  if (width && height) {
    return { width, height };
  }

  const asset = getObjectValue(part, 'image') ?? getObjectValue(part, 'data');
  const buffer = decodeImageBuffer(asset);
  if (!buffer) {
    return { width, height };
  }

  const measured = measureImageBuffer(buffer);
  if (!measured) {
    return { width, height };
  }

  const measuredWidth = getFiniteNumber(measured.width);
  const measuredHeight = getFiniteNumber(measured.height);

  if (!measuredWidth || !measuredHeight) {
    return { width, height };
  }

  const resolved = {
    width: width ?? measuredWidth,
    height: height ?? measuredHeight,
  };

  persistImageDimensions(part, resolved as { width: number; height: number });
  return resolved;
}

function getBase64Size(base64: string): number {
  const sanitized = base64.replace(/\s+/g, '');
  const padding = sanitized.endsWith('==') ? 2 : sanitized.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((sanitized.length * 3) / 4) - padding);
}

function resolveImageSourceStats(image: unknown): { source: 'url' | 'data-uri' | 'binary'; sizeBytes?: number } {
  if (image instanceof URL) {
    return { source: 'url' };
  }

  if (typeof image === 'string') {
    if (isHttpUrlString(image)) {
      return { source: 'url' };
    }

    if (image.startsWith('data:')) {
      const commaIndex = image.indexOf(',');
      const encoded = commaIndex === -1 ? '' : image.slice(commaIndex + 1);
      return {
        source: 'data-uri',
        sizeBytes: getBase64Size(encoded),
      };
    }

    return {
      source: 'binary',
      sizeBytes: getBase64Size(image),
    };
  }

  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(image)) {
    return { source: 'binary', sizeBytes: image.length };
  }

  if (image instanceof Uint8Array) {
    return { source: 'binary', sizeBytes: image.byteLength };
  }

  if (image instanceof ArrayBuffer) {
    return { source: 'binary', sizeBytes: image.byteLength };
  }

  if (ArrayBuffer.isView(image)) {
    return { source: 'binary', sizeBytes: image.byteLength };
  }

  return { source: 'binary' };
}

function getPathnameExtension(value: string): string | undefined {
  const normalized = value.split('#', 1)[0]?.split('?', 1)[0] ?? value;
  const match = normalized.match(/\.([a-z0-9]+)$/i);
  return match?.[1]?.toLowerCase();
}

function hasImageFilenameExtension(filename: unknown): boolean {
  return typeof filename === 'string' && IMAGE_FILE_EXTENSIONS.has(getPathnameExtension(filename) ?? '');
}

function isImageLikeFilePart(part: CacheablePart): boolean {
  if (getObjectValue(part, 'type') !== 'file') {
    return false;
  }

  const mimeType = getObjectValue(part, 'mimeType');
  if (typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('image/')) {
    return true;
  }

  const data = getObjectValue(part, 'data');
  if (typeof data === 'string' && data.startsWith('data:image/')) {
    return true;
  }

  if (data instanceof URL && hasImageFilenameExtension(data.pathname)) {
    return true;
  }

  if (isHttpUrlString(data)) {
    try {
      const url = new URL(data as string);
      if (hasImageFilenameExtension(url.pathname)) {
        return true;
      }
    } catch {
      // ignore invalid URL string
    }
  }

  return hasImageFilenameExtension(getObjectValue(part, 'filename'));
}

function resolveProviderId(modelContext?: TokenCounterModelContext): string | undefined {
  return modelContext?.provider?.toLowerCase();
}

function resolveModelId(modelContext?: TokenCounterModelContext): string {
  return modelContext?.modelId?.toLowerCase() ?? '';
}

function resolveOpenAIImageEstimatorConfig(modelContext?: TokenCounterModelContext): ImageTokenEstimatorConfig {
  const modelId = resolveModelId(modelContext);

  if (modelId.startsWith('gpt-5') || modelId === 'gpt-5-chat-latest') {
    return { baseTokens: 70, tileTokens: 140, fallbackTiles: 4 };
  }

  if (modelId.startsWith('gpt-4o-mini')) {
    return { baseTokens: 2833, tileTokens: 5667, fallbackTiles: 1 };
  }

  if (modelId.startsWith('o1') || modelId.startsWith('o3')) {
    return { baseTokens: 75, tileTokens: 150, fallbackTiles: 4 };
  }

  if (modelId.includes('computer-use')) {
    return { baseTokens: 65, tileTokens: 129, fallbackTiles: 4 };
  }

  return DEFAULT_IMAGE_ESTIMATOR;
}

function isGoogleGemini3Model(modelContext?: TokenCounterModelContext): boolean {
  return resolveProviderId(modelContext) === 'google' && resolveModelId(modelContext).startsWith('gemini-3');
}

function scaleDimensionsForOpenAIHighDetail(width: number, height: number): { width: number; height: number } {
  let scaledWidth = width;
  let scaledHeight = height;
  const largestSide = Math.max(scaledWidth, scaledHeight);

  if (largestSide > 2048) {
    const ratio = 2048 / largestSide;
    scaledWidth *= ratio;
    scaledHeight *= ratio;
  }

  const shortestSide = Math.min(scaledWidth, scaledHeight);
  if (shortestSide > 768) {
    const ratio = 768 / shortestSide;
    scaledWidth *= ratio;
    scaledHeight *= ratio;
  }

  return {
    width: Math.max(1, Math.round(scaledWidth)),
    height: Math.max(1, Math.round(scaledHeight)),
  };
}

function scaleDimensionsForAnthropic(width: number, height: number): { width: number; height: number } {
  const largestSide = Math.max(width, height);
  if (largestSide <= ANTHROPIC_IMAGE_MAX_LONG_EDGE) {
    return { width, height };
  }

  const ratio = ANTHROPIC_IMAGE_MAX_LONG_EDGE / largestSide;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

function estimateOpenAIHighDetailTiles(
  dimensions: { width?: number; height?: number },
  sourceStats: { sizeBytes?: number },
  estimator: ImageTokenEstimatorConfig,
): number {
  if (dimensions.width && dimensions.height) {
    const scaled = scaleDimensionsForOpenAIHighDetail(dimensions.width, dimensions.height);
    return Math.max(1, Math.ceil(scaled.width / 512) * Math.ceil(scaled.height / 512));
  }

  if (sourceStats.sizeBytes !== undefined) {
    if (sourceStats.sizeBytes <= 512 * 1024) return 1;
    if (sourceStats.sizeBytes <= 2 * 1024 * 1024) return 4;
    if (sourceStats.sizeBytes <= 4 * 1024 * 1024) return 6;
    return 8;
  }

  return estimator.fallbackTiles;
}

function resolveEffectiveOpenAIImageDetail(
  detail: ImageTokenDetail,
  dimensions: { width?: number; height?: number },
  sourceStats: { sizeBytes?: number },
): Exclude<ImageTokenDetail, 'auto'> {
  if (detail === 'low' || detail === 'high') return detail;

  if (dimensions.width && dimensions.height) {
    return Math.max(dimensions.width, dimensions.height) > 768 ? 'high' : 'low';
  }

  if (sourceStats.sizeBytes !== undefined) {
    return sourceStats.sizeBytes > 1024 * 1024 ? 'high' : 'low';
  }

  return 'low';
}

function estimateLegacyGoogleImageTiles(dimensions: { width?: number; height?: number }): number {
  if (!dimensions.width || !dimensions.height) return 1;
  return Math.max(1, Math.ceil(dimensions.width / 768) * Math.ceil(dimensions.height / 768));
}

function estimateAnthropicImageTokens(
  dimensions: { width?: number; height?: number },
  sourceStats: { sizeBytes?: number },
): number {
  if (dimensions.width && dimensions.height) {
    const scaled = scaleDimensionsForAnthropic(dimensions.width, dimensions.height);
    return Math.max(1, Math.ceil(scaled.width * scaled.height * ANTHROPIC_IMAGE_TOKENS_PER_PIXEL));
  }

  if (sourceStats.sizeBytes !== undefined) {
    if (sourceStats.sizeBytes <= 512 * 1024) return 341;
    if (sourceStats.sizeBytes <= 2 * 1024 * 1024) return 1366;
    if (sourceStats.sizeBytes <= 4 * 1024 * 1024) return 2048;
    return 2731;
  }

  return 1600;
}

/**
 * Per-page PDF token costs by provider. Providers bill PDFs per page (rendered page image plus
 * extracted text), so the byte size says little: a one-page vector drawing can be 6 MB.
 *
 * - OpenAI / unknown: measured with `responses/input_tokens` on gpt-5, an image-only page
 *   (scan or drawing, any file size) is ~670 and text adds its own tokens: 250–800 for plain
 *   text and slides, up to ~2,800 for dense forms. 1,300 sits between, erring high.
 * - Anthropic: 1,500–3,000 tokens per page; the documented low end.
 * - Google: 560 tokens per page, measured with Gemini `countTokens` on 2.5 and 3 for every
 *   page kind.
 */
const PDF_TOKENS_PER_PAGE = { openai: 1300, anthropic: 1500, google: 560 } as const;

/**
 * Bytes per page to assume when a PDF's page count can't be read. Text pages run ~5–50 KB and
 * scans or drawings 100 KB to several MB, so this sits between them; it only applies to PDFs
 * whose page tree is unreadable.
 */
const PDF_FALLBACK_BYTES_PER_PAGE = 100_000;

function getPdfTokensPerPage(provider: string | undefined): number {
  if (provider === 'google') return PDF_TOKENS_PER_PAGE.google;
  if (provider === 'anthropic') return PDF_TOKENS_PER_PAGE.anthropic;
  return PDF_TOKENS_PER_PAGE.openai;
}

function normalizeMimeType(mimeType: string): string {
  // MIME types are case-insensitive (RFC 2045) and may carry parameters like
  // `application/pdf; charset=binary` — normalize before branching.
  return (mimeType ?? '').toLowerCase().split(';', 1)[0]!.trim();
}

/**
 * Reads a PDF part's page count, persisting it on the part (like image dimensions) so the
 * bytes are parsed once. Persists `null` when the PDF can't be read, so that isn't retried.
 */
function resolvePdfPageCount(part: CacheablePart): number | undefined {
  const mastraMetadata = getPartMastraMetadata(part);
  if (mastraMetadata && 'pdfPageCount' in mastraMetadata) {
    return getFiniteNumber(mastraMetadata.pdfPageCount);
  }

  const buffer = decodeImageBuffer(getObjectValue(part, 'data'));
  if (!buffer) return undefined;

  const pageCount = countPdfPages(buffer);
  ensurePartMastraMetadata(part).pdfPageCount = pageCount ?? null;
  return pageCount;
}

/**
 * Maps a non-image file part to a token estimate, using a provider-aware heuristic. This is the
 * non-image-file equivalent of {@link estimateAnthropicImageTokens} /
 * {@link estimateOpenAIHighDetailTiles}: it doesn't try to be exact, just close enough that the
 * Observational Memory threshold check trips on large attachments and not on small ones.
 *
 * - PDFs: page count × {@link PDF_TOKENS_PER_PAGE}. When the page count can't be read, pages are
 *   assumed from {@link PDF_FALLBACK_BYTES_PER_PAGE}.
 * - Text-ish mime types (`text/*`, JSON, XML, YAML) and unknown binary: `bytes / 4`.
 */
function estimateFileTokensFromBytes(
  provider: string | undefined,
  mimeType: string,
  sizeBytes: number,
  pdfPageCount: number | undefined,
): number {
  if (normalizeMimeType(mimeType) === 'application/pdf') {
    const pages = pdfPageCount ?? Math.max(1, Math.ceil(sizeBytes / PDF_FALLBACK_BYTES_PER_PAGE));
    return pages * getPdfTokensPerPage(provider);
  }

  return Math.max(1, Math.ceil(sizeBytes / 4));
}

/**
 * Builds a fixed token estimate for a non-image file part from its contents.
 * Returns `undefined` when the part has no measurable body (e.g. a remote URL
 * with no fetched content) — in that case the caller falls back to the
 * descriptor-only estimate, which preserves prior behavior for URL-only parts.
 *
 * Mirrors {@link estimateImageAssetTokens} so non-image files share the same
 * cache shape as images and benefit from the same persistence path via
 * `readOrPersistFixedPartEstimate`.
 */
function estimateNonImageFileTokens(
  modelContext: TokenCounterModelContext | undefined,
  part: CacheablePart,
): { tokens: number; cachePayload: string } | undefined {
  const sourceStats = resolveImageSourceStats(getObjectValue(part, 'data'));
  if (sourceStats.sizeBytes === undefined) {
    return undefined;
  }

  const provider = resolveProviderId(modelContext);
  const modelId = modelContext?.modelId ?? null;
  const mimeType = getAttachmentMimeType(part, 'application/octet-stream');
  const filename = getAttachmentFilename(part) ?? null;
  const isPdf = normalizeMimeType(mimeType) === 'application/pdf';
  const pdfPageCount = isPdf ? resolvePdfPageCount(part) : undefined;
  const tokens = estimateFileTokensFromBytes(provider, mimeType, sourceStats.sizeBytes, pdfPageCount);

  return {
    tokens,
    cachePayload: JSON.stringify({
      kind: 'non-image-file',
      provider: provider ?? 'fallback',
      modelId,
      // A distinct estimator id for PDFs keys their cache entries apart from the old
      // bytes-based ones, so counts stored before page-based estimates are recomputed.
      estimator: isPdf ? 'pdf-pages' : 'bytes',
      ...(isPdf ? { pdfPageCount: pdfPageCount ?? null } : {}),
      source: sourceStats.source,
      sizeBytes: sourceStats.sizeBytes,
      mimeType,
      filename,
    }),
  };
}

function estimateGoogleImageTokens(
  modelContext: TokenCounterModelContext | undefined,
  part: CacheablePart,
  dimensions: { width?: number; height?: number },
): { tokens: number; mediaResolution: GoogleMediaResolution } {
  if (isGoogleGemini3Model(modelContext)) {
    const mediaResolution = resolveGoogleMediaResolution(part);
    return {
      tokens: GOOGLE_GEMINI_3_IMAGE_TOKENS_BY_RESOLUTION[mediaResolution],
      mediaResolution,
    };
  }

  return {
    tokens: estimateLegacyGoogleImageTiles(dimensions) * GOOGLE_LEGACY_IMAGE_TOKENS_PER_TILE,
    mediaResolution: 'unspecified',
  };
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

type ProviderApiKeyResolver = { _resolveProviderApiKey(): Promise<string | undefined> };

/** The Mastra router model behind `model` (itself, or the one it wraps), when it can report its provider key. */
function findProviderApiKeyResolver(model: object): ProviderApiKeyResolver | undefined {
  for (const candidate of [model, (model as { model?: unknown }).model]) {
    if (
      typeof candidate === 'object' &&
      candidate !== null &&
      typeof (candidate as Partial<ProviderApiKeyResolver>)._resolveProviderApiKey === 'function'
    ) {
      return candidate as ProviderApiKeyResolver;
    }
  }
  return undefined;
}

/** The key the main model calls its provider with, when it is a Mastra router model. */
async function resolveModelApiKey(model: object | undefined): Promise<string | undefined> {
  const resolver = model ? findProviderApiKeyResolver(model) : undefined;
  return resolver ? nonBlank(await resolver._resolveProviderApiKey()) : undefined;
}

/** Configured key, then the main model's own key, then the provider's env var. */
async function resolveCountApiKey(
  provider: string,
  apiKeys: TokenCountingApiKeys | undefined,
  model: object | undefined,
): Promise<string | undefined> {
  return (
    nonBlank(apiKeys?.[provider as keyof TokenCountingApiKeys]) ??
    (await resolveModelApiKey(model)) ??
    getProviderApiKey(provider)
  );
}

function getProviderApiKey(provider: string): string | undefined {
  for (const envVar of PROVIDER_API_KEY_ENV_VARS[provider] ?? []) {
    const value = process.env[envVar];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }

  return undefined;
}

function getAttachmentFilename(part: CacheablePart): string | undefined {
  const explicitFilename = getObjectValue(part, 'filename');
  if (typeof explicitFilename === 'string' && explicitFilename.trim().length > 0) {
    return explicitFilename.trim();
  }

  return getFilenameFromAttachmentData(getObjectValue(part, 'data') ?? getObjectValue(part, 'image'));
}

function getAttachmentMimeType(part: CacheablePart, fallback: string): string {
  const mimeType = getObjectValue(part, 'mimeType');
  if (typeof mimeType === 'string' && mimeType.trim().length > 0) {
    return mimeType.trim();
  }

  const asset = getObjectValue(part, 'data') ?? getObjectValue(part, 'image');
  if (typeof asset === 'string' && asset.startsWith('data:')) {
    const semicolonIndex = asset.indexOf(';');
    const commaIndex = asset.indexOf(',');
    const endIndex = semicolonIndex === -1 ? commaIndex : Math.min(semicolonIndex, commaIndex);
    if (endIndex > 5) {
      return asset.slice(5, endIndex);
    }
  }

  return fallback;
}

function getAttachmentUrl(asset: unknown): string | undefined {
  if (asset instanceof URL) {
    return asset.toString();
  }

  if (typeof asset === 'string' && /^(https?:\/\/|data:)/i.test(asset)) {
    return asset;
  }

  return undefined;
}

function getAttachmentFingerprint(asset: unknown): { url?: string; contentHash?: string } {
  const url = getAttachmentUrl(asset);
  if (url) {
    return { url };
  }

  const base64 = encodeAttachmentBase64(asset);
  if (base64) {
    return { contentHash: createHash('sha256').update(base64).digest('hex') };
  }

  return {};
}

function encodeAttachmentBase64(asset: unknown): string | undefined {
  if (typeof asset === 'string') {
    if (asset.startsWith('data:')) {
      const commaIndex = asset.indexOf(',');
      return commaIndex === -1 ? undefined : asset.slice(commaIndex + 1);
    }

    if (/^https?:\/\//i.test(asset)) {
      return undefined;
    }

    return asset;
  }

  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(asset)) {
    return asset.toString('base64');
  }

  if (asset instanceof Uint8Array) {
    return Buffer.from(asset).toString('base64');
  }

  if (asset instanceof ArrayBuffer) {
    return Buffer.from(asset).toString('base64');
  }

  if (ArrayBuffer.isView(asset)) {
    return Buffer.from(asset.buffer, asset.byteOffset, asset.byteLength).toString('base64');
  }

  return undefined;
}

function createTimeoutSignal(timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error(`Attachment token counting timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  const cleanup = () => clearTimeout(timeout);
  controller.signal.addEventListener('abort', cleanup, { once: true });
  return { signal: controller.signal, cleanup };
}

function getNumericResponseField(value: unknown, paths: string[][]): number | undefined {
  for (const path of paths) {
    let current: unknown = value;
    for (const segment of path) {
      current = getObjectValue(current, segment);
      if (current === undefined) break;
    }

    if (typeof current === 'number' && Number.isFinite(current)) {
      return current;
    }
  }

  return undefined;
}

function toOpenAIInputPart(part: CacheablePart): Record<string, unknown> | undefined {
  if (getObjectValue(part, 'type') === 'image' || isImageLikeFilePart(part)) {
    const asset = getObjectValue(part, 'image') ?? getObjectValue(part, 'data');
    const imageUrl = getAttachmentUrl(asset);
    if (imageUrl) {
      return { type: 'input_image', image_url: imageUrl, detail: resolveImageDetail(part) };
    }

    const base64 = encodeAttachmentBase64(asset);
    if (!base64) return undefined;
    return {
      type: 'input_image',
      image_url: `data:${getAttachmentMimeType(part, 'image/png')};base64,${base64}`,
      detail: resolveImageDetail(part),
    };
  }

  if (getObjectValue(part, 'type') === 'file') {
    const asset = getObjectValue(part, 'data');
    const fileUrl = getAttachmentUrl(asset);
    return fileUrl
      ? {
          type: 'input_file',
          file_url: fileUrl,
          filename: getAttachmentFilename(part) ?? 'attachment',
        }
      : (() => {
          const base64 = encodeAttachmentBase64(asset);
          if (!base64) return undefined;
          return {
            type: 'input_file',
            file_data: `data:${getAttachmentMimeType(part, 'application/octet-stream')};base64,${base64}`,
            filename: getAttachmentFilename(part) ?? 'attachment',
          };
        })();
  }

  return undefined;
}

function toAnthropicContentPart(part: CacheablePart): Record<string, unknown> | undefined {
  const asset = getObjectValue(part, 'image') ?? getObjectValue(part, 'data');
  const url = getAttachmentUrl(asset);

  if (getObjectValue(part, 'type') === 'image' || isImageLikeFilePart(part)) {
    return url && /^https?:\/\//i.test(url)
      ? { type: 'image', source: { type: 'url', url } }
      : (() => {
          const base64 = encodeAttachmentBase64(asset);
          if (!base64) return undefined;
          return {
            type: 'image',
            source: { type: 'base64', media_type: getAttachmentMimeType(part, 'image/png'), data: base64 },
          };
        })();
  }

  if (getObjectValue(part, 'type') === 'file') {
    return url && /^https?:\/\//i.test(url)
      ? { type: 'document', source: { type: 'url', url } }
      : (() => {
          const base64 = encodeAttachmentBase64(asset);
          if (!base64) return undefined;
          return {
            type: 'document',
            source: { type: 'base64', media_type: getAttachmentMimeType(part, 'application/pdf'), data: base64 },
          };
        })();
  }

  return undefined;
}

function toGooglePart(part: CacheablePart): Record<string, unknown> | undefined {
  const asset = getObjectValue(part, 'image') ?? getObjectValue(part, 'data');
  const url = getAttachmentUrl(asset);
  const mimeType = getAttachmentMimeType(
    part,
    getObjectValue(part, 'type') === 'file' && !isImageLikeFilePart(part) ? 'application/pdf' : 'image/png',
  );

  if (url && !url.startsWith('data:')) {
    return { fileData: { mimeType, fileUri: url } };
  }

  const base64 = encodeAttachmentBase64(asset);
  if (!base64) return undefined;
  return { inlineData: { mimeType, data: base64 } };
}

async function fetchOpenAIAttachmentTokenEstimate(
  modelId: string,
  part: CacheablePart,
  apiKey: string | undefined,
): Promise<number | undefined> {
  const inputPart = toOpenAIInputPart(part);
  if (!apiKey || !inputPart) return undefined;

  const { signal, cleanup } = createTimeoutSignal(ATTACHMENT_COUNT_TIMEOUT_MS);
  try {
    const response = await fetch('https://api.openai.com/v1/responses/input_tokens', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: modelId,
        input: [{ type: 'message', role: 'user', content: [inputPart] }],
      }),
      signal,
    });

    if (!response.ok) return undefined;
    const body = await response.json();
    return getNumericResponseField(body, [
      ['input_tokens'],
      ['total_tokens'],
      ['usage', 'input_tokens'],
      ['usage', 'total_tokens'],
    ]);
  } finally {
    cleanup();
  }
}

async function fetchAnthropicAttachmentTokenEstimate(
  modelId: string,
  part: CacheablePart,
  apiKey: string | undefined,
): Promise<number | undefined> {
  const contentPart = toAnthropicContentPart(part);
  if (!apiKey || !contentPart) return undefined;

  const { signal, cleanup } = createTimeoutSignal(ATTACHMENT_COUNT_TIMEOUT_MS);
  try {
    const response = await fetch('https://api.anthropic.com/v1/messages/count_tokens', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: [contentPart] }],
      }),
      signal,
    });

    if (!response.ok) return undefined;
    const body = await response.json();
    return getNumericResponseField(body, [['input_tokens']]);
  } finally {
    cleanup();
  }
}

async function fetchGoogleAttachmentTokenEstimate(
  modelId: string,
  part: CacheablePart,
  apiKey: string | undefined,
): Promise<number | undefined> {
  const googlePart = toGooglePart(part);
  if (!apiKey || !googlePart) return undefined;

  const { signal, cleanup } = createTimeoutSignal(ATTACHMENT_COUNT_TIMEOUT_MS);
  try {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelId}:countTokens`, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [googlePart] }],
      }),
      signal,
    });

    if (!response.ok) return undefined;
    const body = await response.json();
    return getNumericResponseField(body, [['totalTokens'], ['total_tokens']]);
  } finally {
    cleanup();
  }
}

/**
 * Token counting utility using tokenx for rough local estimation and
 * provider-aware heuristics for image parts so multimodal prompts are not
 * undercounted as generic JSON blobs.
 */
export class TokenCounter {
  private readonly tokenEstimator?: TokenEstimator;
  // A composite estimate can include multiple text calls. If any fell back, neither
  // the persisted estimate nor the in-process memo may hide a later recovery.
  private fallbacks = 0;

  private get cacheSource(): string {
    const prefix = `v${TOKEN_ESTIMATE_CACHE_VERSION}:`;
    if (this.countString !== TokenCounter.prototype.countString) return `${prefix}custom`;
    return this.tokenEstimator ? `${prefix}custom:${this.tokenEstimator.id}` : `${prefix}tokenx`;
  }
  private readonly defaultModelContext?: ParsedModelContext;
  private readonly apiKeys?: TokenCountingApiKeys;
  private readonly inFlightAttachmentCounts = new Map<string, Promise<number | undefined>>();
  private readonly multimodalToolResultCounts = new WeakMap<object, { resultKey: string; tokens: number }>();

  // Per-message overhead: accounts for role tokens, message framing, and separators.
  // 3.8 remains a practical average across providers for OM thresholding.
  private static readonly TOKENS_PER_MESSAGE = 3.8;
  // Conversation-level overhead: system prompt framing, reply priming tokens, etc.
  private static readonly TOKENS_PER_CONVERSATION = 24;

  constructor(options?: TokenCounterOptions) {
    this.defaultModelContext = parseModelContext(options?.model);
    this.apiKeys = options?.apiKeys;
    this.tokenEstimator = options?.tokenEstimator;
    if (this.tokenEstimator && (typeof this.tokenEstimator.id !== 'string' || !this.tokenEstimator.id.trim())) {
      throw new Error('tokenEstimator.id must be a non-empty string');
    }
  }

  runWithModelContext<T>(model: string | TokenCounterModelContext | undefined, fn: () => T): T {
    const contexts = new Map(modelContextStorage.getStore());
    contexts.set(this, parseModelContext(model));
    return modelContextStorage.run(contexts, fn);
  }

  private getModelContext(): ParsedModelContext | undefined {
    return modelContextStorage.getStore()?.get(this) ?? this.defaultModelContext;
  }

  /**
   * Count tokens in a plain string
   */
  countString(text: string): number {
    if (!text) return 0;
    const estimator = this.tokenEstimator;
    if (estimator) {
      let reason = 'returned an invalid count';
      try {
        const count = estimator.countString(text);
        if (Number.isFinite(count) && count >= 0) return Math.ceil(count);
      } catch {
        reason = 'threw an error';
      }
      this.fallbacks++;
      if (!warnedEstimators.has(estimator.id)) {
        warnedEstimators.add(estimator.id);
        console.warn(`Token estimator "${estimator.id}" ${reason}; using tokenx for this text.`);
      }
    }
    return estimateTokenCount(text);
  }

  private readOrPersistPartEstimate(part: CacheablePart, kind: string, payload: string): number {
    const key = buildEstimateKey(kind, payload);
    const cached = getPartCacheEntry(part, key);
    if (isValidCacheEntry(cached, key, this.cacheSource)) {
      return cached.tokens;
    }

    const before = this.fallbacks;
    const tokens = this.countString(payload);
    if (this.fallbacks !== before) return tokens;
    setPartCacheEntry(part, key, {
      v: TOKEN_ESTIMATE_CACHE_VERSION,
      source: this.cacheSource,
      key,
      tokens,
    });

    return tokens;
  }

  /**
   * Count one content-only piece of a part (its text, a tool's args or result) the same way as
   * {@link readOrPersistPartEstimate}: a stored count is reused only when its content hash matches.
   * `refs` are the values the payload is built from. While the same part object still holds the same
   * refs, the count from the last call is returned without serializing or hashing again, so a part
   * counted by `getStatus` and then by the next step is hashed once per process.
   * Only string refs are memoized (object payloads are hashed every time, since they can change in place).
   */
  private readOrPersistMemoizedPartEstimate(
    part: CacheablePart,
    kind: string,
    refs: readonly unknown[],
    getPayload: () => string,
  ): number {
    // Only string refs are safe to compare by identity: an object payload can change in place.
    if (!refs.every(ref => typeof ref === 'string')) return this.readOrPersistPartEstimate(part, kind, getPayload());
    let byKind = partCountMemo.get(part);
    const memo = byKind?.get(kind);
    if (
      memo &&
      memo.owner === this &&
      memo.refs.length === refs.length &&
      memo.refs.every((ref, i) => ref === refs[i])
    ) {
      return memo.tokens;
    }
    const before = this.fallbacks;
    const tokens = this.readOrPersistPartEstimate(part, kind, getPayload());
    if (this.fallbacks !== before) return tokens;
    if (!byKind) partCountMemo.set(part, (byKind = new Map()));
    byKind.set(kind, { owner: this, refs, tokens });
    return tokens;
  }

  private readOrPersistFixedPartEstimate(part: CacheablePart, kind: string, payload: string, tokens: number): number {
    const key = buildEstimateKey(kind, payload);
    const cached = getPartCacheEntry(part, key);
    if (isValidCacheEntry(cached, key, this.cacheSource)) {
      return cached.tokens;
    }

    setPartCacheEntry(part, key, {
      v: TOKEN_ESTIMATE_CACHE_VERSION,
      source: this.cacheSource,
      key,
      tokens,
    });

    return tokens;
  }

  private readOrPersistMessageEstimate(message: MastraDBMessage, kind: string, payload: string): number {
    const key = buildEstimateKey(kind, payload);
    const cached = getMessageCacheEntry(message, key);
    if (isValidCacheEntry(cached, key, this.cacheSource)) {
      return cached.tokens;
    }

    const before = this.fallbacks;
    const tokens = this.countString(payload);
    if (this.fallbacks !== before) return tokens;
    setMessageCacheEntry(message, key, {
      v: TOKEN_ESTIMATE_CACHE_VERSION,
      source: this.cacheSource,
      key,
      tokens,
    });

    return tokens;
  }

  private resolveToolResultForTokenCounting(
    part: CacheablePart,
    invocationResult: unknown,
  ): { value: unknown; usingStoredModelOutput: boolean } {
    return resolveToolResultValue(part as { providerMetadata?: Record<string, any> }, invocationResult);
  }

  private countMultimodalToolResultContent(part: CacheablePart, toolResult: unknown): number | undefined {
    if (!toolResult || typeof toolResult !== 'object') {
      return undefined;
    }

    const output = toolResult as Record<string, unknown>;
    const content = output.type === 'content' && Array.isArray(output.value) ? output.value : output.content;
    // Only results carrying attachment data are counted here. Check the shape before hashing so
    // plain JSON results don't pay a full serialization on every count just to be ruled out.
    if (!Array.isArray(content) || !content.some(isAttachmentContentPart)) {
      return undefined;
    }

    const resultKey = buildEstimateKey('tool-result-multimodal-content-source', JSON.stringify(toolResult));
    const cached = this.multimodalToolResultCounts.get(part);
    if (cached?.resultKey === resultKey) {
      return cached.tokens;
    }

    // Keyed by the raw result and the model, and checked before any attachment is decoded, so a
    // message reloaded from storage reuses its estimate instead of decoding every image again.
    const modelContext = this.getModelContext();
    const persistedKey = buildEstimateKey(
      'tool-result-multimodal-content',
      JSON.stringify({ resultKey, provider: modelContext?.provider, modelId: modelContext?.modelId }),
    );
    const persisted = getPartCacheEntry(part, persistedKey);
    if (isValidCacheEntry(persisted, persistedKey, this.cacheSource)) {
      this.multimodalToolResultCounts.set(part, { resultKey, tokens: persisted.tokens });
      return persisted.tokens;
    }

    const before = this.fallbacks;
    let hasAttachment = false;
    let tokens = 0;
    const countJsonContentPart = (contentPart: Record<string, unknown>) => {
      const formatted = serializeToolResultForTokenCounting(contentPart);
      tokens += this.countString(formatted);
    };

    for (const item of content) {
      if (!item || typeof item !== 'object') {
        continue;
      }

      const contentPart = item as Record<string, unknown>;
      const partType = contentPart.type;

      if (partType === 'text') {
        const text = typeof contentPart.text === 'string' ? contentPart.text : String(contentPart.value ?? '');
        tokens += this.countString(text);
        continue;
      }

      if (
        partType === 'image' ||
        partType === 'image-data' ||
        (partType === 'media' && String(contentPart.mediaType ?? '').startsWith('image/'))
      ) {
        if (typeof contentPart.data !== 'string') {
          countJsonContentPart(contentPart);
          continue;
        }
        hasAttachment = true;
        const imagePart = {
          type: 'image',
          image: contentPart.data,
          mimeType: contentPart.mediaType ?? contentPart.mimeType,
          providerOptions: contentPart.providerOptions,
          providerMetadata: contentPart.providerMetadata,
        };
        const clientEstimate = getClientPartTokenEstimate(imagePart);
        if (clientEstimate) {
          tokens += clientEstimate.tokens;
          continue;
        }

        const estimate = this.estimateImageTokens(imagePart);
        tokens += estimate.tokens;
        continue;
      }

      if (partType === 'audio' || partType === 'file-data' || partType === 'media') {
        if (typeof contentPart.data !== 'string') {
          countJsonContentPart(contentPart);
          continue;
        }
        hasAttachment = true;
        const filePart = {
          type: 'file',
          data: contentPart.data,
          mimeType: contentPart.mediaType ?? contentPart.mimeType,
          filename: contentPart.filename,
          providerOptions: contentPart.providerOptions,
          providerMetadata: contentPart.providerMetadata,
        };

        const clientEstimate = getClientPartTokenEstimate(filePart);
        if (clientEstimate) {
          tokens += clientEstimate.tokens;
          continue;
        }

        if (isImageLikeFilePart(filePart)) {
          const estimate = this.estimateImageLikeFileTokens(filePart);
          tokens += estimate.tokens;
          continue;
        }

        const byteEstimate = estimateNonImageFileTokens(this.getModelContext(), filePart);
        if (byteEstimate) {
          tokens += byteEstimate.tokens;
          continue;
        }

        const descriptor = serializeNonImageFilePartForTokenCounting(filePart);
        tokens += this.countString(descriptor);
        continue;
      }

      countJsonContentPart(contentPart);
    }

    if (!hasAttachment) {
      return undefined;
    }

    if (this.fallbacks !== before) return tokens;
    setPartCacheEntry(part, persistedKey, {
      v: TOKEN_ESTIMATE_CACHE_VERSION,
      source: this.cacheSource,
      key: persistedKey,
      tokens,
    });
    this.multimodalToolResultCounts.set(part, { resultKey, tokens });
    return tokens;
  }

  private estimateImageAssetTokens(part: CacheablePart, asset: unknown, kind: 'image' | 'file'): ImageTokenEstimate {
    const modelContext = this.getModelContext();
    const provider = resolveProviderId(modelContext);
    const modelId = modelContext?.modelId ?? null;
    const detail = resolveImageDetail(part);
    const dimensions = resolveImageDimensions(part);
    const sourceStats = resolveImageSourceStats(asset);

    if (provider === 'google') {
      const googleEstimate = estimateGoogleImageTokens(modelContext, part, dimensions);
      return {
        tokens: googleEstimate.tokens,
        cachePayload: JSON.stringify({
          kind,
          provider,
          modelId,
          estimator: isGoogleGemini3Model(modelContext) ? 'google-gemini-3' : 'google-legacy',
          mediaResolution: googleEstimate.mediaResolution,
          width: dimensions.width ?? null,
          height: dimensions.height ?? null,
          source: sourceStats.source,
          sizeBytes: sourceStats.sizeBytes ?? null,
          mimeType: getObjectValue(part, 'mimeType') ?? null,
          filename: getObjectValue(part, 'filename') ?? null,
        }),
      };
    }

    if (provider === 'anthropic') {
      return {
        tokens: estimateAnthropicImageTokens(dimensions, sourceStats),
        cachePayload: JSON.stringify({
          kind,
          provider,
          modelId,
          estimator: 'anthropic',
          width: dimensions.width ?? null,
          height: dimensions.height ?? null,
          source: sourceStats.source,
          sizeBytes: sourceStats.sizeBytes ?? null,
          mimeType: getObjectValue(part, 'mimeType') ?? null,
          filename: getObjectValue(part, 'filename') ?? null,
        }),
      };
    }

    const estimator = resolveOpenAIImageEstimatorConfig(modelContext);
    const effectiveDetail = resolveEffectiveOpenAIImageDetail(detail, dimensions, sourceStats);
    const tiles = effectiveDetail === 'high' ? estimateOpenAIHighDetailTiles(dimensions, sourceStats, estimator) : 0;
    const tokens = estimator.baseTokens + tiles * estimator.tileTokens;

    return {
      tokens,
      cachePayload: JSON.stringify({
        kind,
        provider,
        modelId,
        estimator: provider === 'openai' ? 'openai' : 'fallback',
        detail,
        effectiveDetail,
        width: dimensions.width ?? null,
        height: dimensions.height ?? null,
        source: sourceStats.source,
        sizeBytes: sourceStats.sizeBytes ?? null,
        mimeType: getObjectValue(part, 'mimeType') ?? null,
        filename: getObjectValue(part, 'filename') ?? null,
      }),
    };
  }

  private estimateImageTokens(part: CacheablePart): ImageTokenEstimate {
    return this.estimateImageAssetTokens(part, part.image, 'image');
  }

  private estimateImageLikeFileTokens(part: CacheablePart): ImageTokenEstimate {
    return this.estimateImageAssetTokens(part, part.data, 'file');
  }

  private countAttachmentPartSync(part: CacheablePart): number | undefined {
    if (part.type === 'image' || part.type === 'file') {
      const clientEstimate = getClientPartTokenEstimate(part);
      if (clientEstimate) {
        return clientEstimate.tokens;
      }
    }

    if (part.type === 'image') {
      const estimate = this.estimateImageTokens(part);
      return this.readOrPersistFixedPartEstimate(part, 'image', estimate.cachePayload, estimate.tokens);
    }

    if (part.type === 'file' && isImageLikeFilePart(part)) {
      const estimate = this.estimateImageLikeFileTokens(part);
      return this.readOrPersistFixedPartEstimate(part, 'image-like-file', estimate.cachePayload, estimate.tokens);
    }

    if (part.type === 'file') {
      const byteEstimate = estimateNonImageFileTokens(this.getModelContext(), part);
      if (byteEstimate) {
        return this.readOrPersistFixedPartEstimate(
          part,
          'non-image-file',
          byteEstimate.cachePayload,
          byteEstimate.tokens,
        );
      }
      return this.readOrPersistPartEstimate(part, 'file-descriptor', serializeNonImageFilePartForTokenCounting(part));
    }

    return undefined;
  }

  private buildRemoteAttachmentCachePayload(part: CacheablePart): string | undefined {
    const isImageAttachment = part.type === 'image' || (part.type === 'file' && isImageLikeFilePart(part));
    const isNonImageFileAttachment = part.type === 'file' && !isImageAttachment;
    if (!isImageAttachment && !isNonImageFileAttachment) {
      return undefined;
    }

    const modelContext = this.getModelContext();
    const provider = resolveProviderId(modelContext);
    const modelId = modelContext?.modelId ?? null;
    if (modelContext?.gateway || !provider || !modelId || !['openai', 'google', 'anthropic'].includes(provider)) {
      return undefined;
    }

    const asset = getObjectValue(part, 'image') ?? getObjectValue(part, 'data');
    const sourceStats = resolveImageSourceStats(asset);
    const fingerprint = getAttachmentFingerprint(asset);
    return JSON.stringify({
      strategy: 'provider-endpoint',
      provider,
      modelId,
      type: getObjectValue(part, 'type') ?? null,
      detail: isImageAttachment ? resolveImageDetail(part) : null,
      mediaResolution: provider === 'google' && isImageAttachment ? resolveGoogleMediaResolution(part) : null,
      mimeType: getAttachmentMimeType(part, isNonImageFileAttachment ? 'application/pdf' : 'image/png'),
      filename: getAttachmentFilename(part) ?? null,
      source: sourceStats.source,
      sizeBytes: sourceStats.sizeBytes ?? null,
      assetUrl: fingerprint.url ?? null,
      assetHash: fingerprint.contentHash ?? null,
    });
  }

  private async fetchProviderAttachmentTokenEstimate(part: CacheablePart): Promise<number | undefined> {
    const modelContext = this.getModelContext();
    const provider = resolveProviderId(modelContext);
    const modelId = modelContext?.modelId;
    if (modelContext?.gateway || !provider || !modelId) return undefined;
    // A router model answers this itself (parseModelContext); string IDs and plain
    // { provider, modelId } contexts carry no router, so read the override here, at count time.
    if (!modelContext.model && readProviderBaseUrlOverride(provider)) return undefined;

    try {
      const apiKey = await resolveCountApiKey(provider, this.apiKeys, modelContext?.model);
      if (provider === 'openai') {
        return await fetchOpenAIAttachmentTokenEstimate(modelId, part, apiKey);
      }

      if (provider === 'google') {
        return await fetchGoogleAttachmentTokenEstimate(modelId, part, apiKey);
      }

      if (provider === 'anthropic') {
        return await fetchAnthropicAttachmentTokenEstimate(modelId, part, apiKey);
      }
    } catch {
      return undefined;
    }

    return undefined;
  }

  private async countAttachmentPartAsync(part: CacheablePart): Promise<number | undefined> {
    if (part.type === 'image' || part.type === 'file') {
      const clientEstimate = getClientPartTokenEstimate(part);
      if (clientEstimate) {
        return clientEstimate.tokens;
      }
    }

    const isImageAttachment = part.type === 'image' || (part.type === 'file' && isImageLikeFilePart(part));
    const remotePayload = this.buildRemoteAttachmentCachePayload(part);

    if (remotePayload) {
      const remoteKey = buildEstimateKey('attachment-provider', remotePayload);
      const cachedRemote = getPartCacheEntry(part, remoteKey);
      if (isValidCacheEntry(cachedRemote, remoteKey, this.cacheSource)) {
        return cachedRemote.tokens;
      }

      const existingRequest = this.inFlightAttachmentCounts.get(remoteKey);
      if (existingRequest) {
        const remoteTokens = await existingRequest;
        if (typeof remoteTokens === 'number' && Number.isFinite(remoteTokens) && remoteTokens > 0) {
          setPartCacheEntry(part, remoteKey, {
            v: TOKEN_ESTIMATE_CACHE_VERSION,
            source: this.cacheSource,
            key: remoteKey,
            tokens: remoteTokens,
          });
          return remoteTokens;
        }
      } else {
        const remoteRequest = this.fetchProviderAttachmentTokenEstimate(part);
        this.inFlightAttachmentCounts.set(remoteKey, remoteRequest);

        let remoteTokens: number | undefined;
        try {
          remoteTokens = await remoteRequest;
        } finally {
          this.inFlightAttachmentCounts.delete(remoteKey);
        }

        if (typeof remoteTokens === 'number' && Number.isFinite(remoteTokens) && remoteTokens > 0) {
          setPartCacheEntry(part, remoteKey, {
            v: TOKEN_ESTIMATE_CACHE_VERSION,
            source: this.cacheSource,
            key: remoteKey,
            tokens: remoteTokens,
          });
          return remoteTokens;
        }
      }

      if (isImageAttachment) {
        await resolveImageDimensionsAsync(part);
      }

      const fallbackPayload = JSON.stringify({
        ...JSON.parse(remotePayload),
        strategy: 'local-fallback',
        ...(isImageAttachment ? resolveImageDimensions(part) : {}),
      });
      const fallbackKey = buildEstimateKey('attachment-provider', fallbackPayload);
      const cachedFallback = getPartCacheEntry(part, fallbackKey);
      if (isValidCacheEntry(cachedFallback, fallbackKey, this.cacheSource)) {
        return cachedFallback.tokens;
      }

      const localTokens = this.countAttachmentPartSync(part);
      if (localTokens === undefined) {
        return undefined;
      }

      setPartCacheEntry(part, fallbackKey, {
        v: TOKEN_ESTIMATE_CACHE_VERSION,
        source: this.cacheSource,
        key: fallbackKey,
        tokens: localTokens,
      });
      return localTokens;
    }

    if (isImageAttachment) {
      await resolveImageDimensionsAsync(part);
    }

    const localTokens = this.countAttachmentPartSync(part);
    return localTokens;
  }

  /**
   * Count the name and the arguments of a tool call. Every state before the tool produces an
   * output holds the same call signature in the context window, so all of those states share
   * these cache kinds, and the estimate stays warm while the invocation moves from one state to
   * the next. Name and args don't change across those states once the call stops streaming.
   */
  private countToolCallSignature(
    part: CacheablePart,
    invocation: MastraToolInvocation,
  ): { tokens: number; overheadDelta: number } {
    let tokens = 0;
    let overheadDelta = 0;
    // Args of a call that is still streaming grow in place, so they keep the payload-keyed count.
    const storable = invocation.state !== 'partial-call';
    const count = (kind: string, ref: unknown, getPayload: () => string) =>
      storable
        ? this.readOrPersistMemoizedPartEstimate(part, kind, [ref], getPayload)
        : this.readOrPersistPartEstimate(part, kind, getPayload());

    if (invocation.toolName) {
      const toolName = invocation.toolName;
      tokens += count('tool-call-name', toolName, () => toolName);
    }
    if (invocation.args !== undefined) {
      const args = invocation.args;
      if (typeof args === 'string') {
        tokens += count('tool-call-args', args, () => args);
      } else {
        tokens += count('tool-call-args-json', args, () => JSON.stringify(args));
        overheadDelta -= 12;
      }
    }

    return { tokens, overheadDelta };
  }

  private countNonAttachmentPart(part: CacheablePart): {
    tokens: number;
    overheadDelta: number;
    /** Number of extra messages this part costs, each charged one `TOKENS_PER_MESSAGE`. */
    extraMessageDelta: number;
  } {
    let overheadDelta = 0;
    let extraMessageDelta = 0;

    if (part.type === 'text') {
      const text = part.text;
      return {
        tokens: this.readOrPersistMemoizedPartEstimate(part, 'text', [text], () => text),
        overheadDelta,
        extraMessageDelta,
      };
    }

    if (part.type === 'tool-invocation') {
      // Typed alias of the untyped part so the branches below narrow the state union down to
      // `never`. A state added to the core type then breaks the build here.
      const invocation: MastraToolInvocation = part.toolInvocation;
      const state = invocation.state;
      let tokens = 0;

      if (state === 'call' || state === 'partial-call' || state === 'approval-requested') {
        // A call that waits for approval still holds its name and args in the context window
        // exactly like a plain call, so it costs the same until the tool produces an output.
        const signature = this.countToolCallSignature(part, invocation);
        return { tokens: signature.tokens, overheadDelta: overheadDelta + signature.overheadDelta, extraMessageDelta };
      }

      if (state === 'approval-responded') {
        // The approval reply travels as its own tool message, so charge one more message of
        // overhead on top of the call signature, plus the reason the user gave with the decision.
        extraMessageDelta++;
        const signature = this.countToolCallSignature(part, invocation);
        tokens += signature.tokens;
        overheadDelta += signature.overheadDelta;
        const reason = invocation.approval?.reason;
        if (reason) {
          tokens += this.readOrPersistMemoizedPartEstimate(part, 'tool-approval-reason', [reason], () => reason);
        }
        return { tokens, overheadDelta, extraMessageDelta };
      }

      if (state === 'result') {
        extraMessageDelta++;
        const signature = this.countToolCallSignature(part, invocation);
        tokens += signature.tokens;
        overheadDelta += signature.overheadDelta;
        const { value: resultForCounting, usingStoredModelOutput } = this.resolveToolResultForTokenCounting(
          part,
          invocation.result,
        );

        const hasResult =
          resultForCounting !== undefined &&
          (typeof resultForCounting !== 'string' || resultForCounting.trim().length > 0);
        if (hasResult) {
          const contentTokens = this.countMultimodalToolResultContent(part, resultForCounting);

          if (contentTokens !== undefined) {
            tokens += contentTokens;
          } else {
            tokens += this.readOrPersistMemoizedPartEstimate(
              part,
              usingStoredModelOutput ? 'tool-result-model-output-json' : 'tool-result-json',
              [resultForCounting],
              () => serializeToolResultForTokenCounting(resultForCounting),
            );
          }

          if (typeof resultForCounting !== 'string') {
            overheadDelta -= 12;
          }
        } else {
          const errorText = toolErrorTextToString(invocation.errorText);
          const fallback = invocation.isError
            ? errorText.trim()
              ? errorText
              : 'Tool execution failed'
            : '[empty result]';
          tokens += this.readOrPersistMemoizedPartEstimate(
            part,
            invocation.isError ? 'tool-result-error' : 'tool-result-json',
            [fallback],
            () => fallback,
          );
        }

        return { tokens, overheadDelta, extraMessageDelta };
      }

      if (state === 'output-denied') {
        // A declined approval carries no tool result; count its denial reason like a small result
        // so token accounting stays consistent.
        extraMessageDelta++;
        const signature = this.countToolCallSignature(part, invocation);
        tokens += signature.tokens;
        overheadDelta += signature.overheadDelta;
        const reason = invocation.approval?.reason?.trim()
          ? invocation.approval.reason
          : 'Tool call was not approved by the user';
        tokens += this.readOrPersistMemoizedPartEstimate(part, 'tool-result-denied', [reason], () => reason);
        return { tokens, overheadDelta, extraMessageDelta };
      }

      if (state === 'output-error') {
        extraMessageDelta++;
        const signature = this.countToolCallSignature(part, invocation);
        tokens += signature.tokens;
        overheadDelta += signature.overheadDelta;
        const errorText = toolErrorTextToString(invocation.errorText);
        const errorMessage = errorText.trim() ? errorText : 'Tool execution failed';
        tokens += this.readOrPersistMemoizedPartEstimate(part, 'tool-result-error', [errorMessage], () => errorMessage);
        return { tokens, overheadDelta, extraMessageDelta };
      }

      // Compile-time exhaustiveness check only. This counter reads rows that another
      // @mastra/core version may have written, so an unknown state must not stop the count.
      // It falls through to the generic serializer below and yields an over-estimate instead.
      const exhaustiveStateCheck: never = state;
      void exhaustiveStateCheck;
    }

    if (typeof part.type === 'string' && part.type.startsWith('data-')) {
      return { tokens: 0, overheadDelta, extraMessageDelta };
    }

    // step-start is a step boundary marker; it carries no model tokens.
    if (part.type === 'step-start') {
      return { tokens: 0, overheadDelta, extraMessageDelta };
    }

    if (part.type === 'reasoning') {
      return { tokens: 0, overheadDelta, extraMessageDelta };
    }

    const serialized = serializePartForTokenCounting(part);
    return {
      tokens: this.readOrPersistPartEstimate(part, `part-${part.type}`, serialized),
      overheadDelta,
      extraMessageDelta,
    };
  }

  /**
   * Count tokens in a single message.
   *
   * Canonical terminal invocations carry their call signature and outcome in one part. Legacy or
   * foreign histories may instead repeat the same signature across separate call and result
   * messages; those signatures are intentionally counted once per message because this API has no
   * sequence context. The conservative overcount can activate observation earlier, never later.
   */
  countMessage(message: MastraDBMessage): number {
    let payloadTokens = this.countString(message.role);
    let overhead = TokenCounter.TOKENS_PER_MESSAGE;
    let extraMessageCount = 0;

    if (typeof message.content === 'string') {
      payloadTokens += this.readOrPersistMessageEstimate(message, 'message-content', message.content);
    } else if (message.content && typeof message.content === 'object') {
      if (message.content.content && !Array.isArray(message.content.parts)) {
        payloadTokens += this.readOrPersistMessageEstimate(message, 'content-content', message.content.content);
      } else if (Array.isArray(message.content.parts)) {
        for (const part of message.content.parts as CacheablePart[]) {
          const attachmentTokens = this.countAttachmentPartSync(part);
          if (attachmentTokens !== undefined) {
            payloadTokens += attachmentTokens;
            continue;
          }

          const result = this.countNonAttachmentPart(part);
          payloadTokens += result.tokens;
          overhead += result.overheadDelta;
          extraMessageCount += result.extraMessageDelta;
        }
      }
    }

    if (extraMessageCount > 0) {
      overhead += extraMessageCount * TokenCounter.TOKENS_PER_MESSAGE;
    }

    return Math.round(payloadTokens + overhead);
  }

  async countMessageAsync(message: MastraDBMessage): Promise<number> {
    let payloadTokens = this.countString(message.role);
    let overhead = TokenCounter.TOKENS_PER_MESSAGE;
    let extraMessageCount = 0;

    if (typeof message.content === 'string') {
      payloadTokens += this.readOrPersistMessageEstimate(message, 'message-content', message.content);
    } else if (message.content && typeof message.content === 'object') {
      if (message.content.content && !Array.isArray(message.content.parts)) {
        payloadTokens += this.readOrPersistMessageEstimate(message, 'content-content', message.content.content);
      } else if (Array.isArray(message.content.parts)) {
        for (const part of message.content.parts as CacheablePart[]) {
          const attachmentTokens = await this.countAttachmentPartAsync(part);
          if (attachmentTokens !== undefined) {
            payloadTokens += attachmentTokens;
            continue;
          }

          const result = this.countNonAttachmentPart(part);
          payloadTokens += result.tokens;
          overhead += result.overheadDelta;
          extraMessageCount += result.extraMessageDelta;
        }
      }
    }

    if (extraMessageCount > 0) {
      overhead += extraMessageCount * TokenCounter.TOKENS_PER_MESSAGE;
    }

    return Math.round(payloadTokens + overhead);
  }

  /**
   * Count tokens in an array of messages
   */
  countMessages(messages: MastraDBMessage[]): number {
    if (!messages || messages.length === 0) return 0;

    let total = TokenCounter.TOKENS_PER_CONVERSATION;
    for (const message of messages) {
      total += this.countMessage(message);
    }
    return total;
  }

  async countMessagesAsync(messages: MastraDBMessage[]): Promise<number> {
    if (!messages || messages.length === 0) return 0;

    const messageTotals = await Promise.all(messages.map(message => this.countMessageAsync(message)));
    return TokenCounter.TOKENS_PER_CONVERSATION + messageTotals.reduce((sum, count) => sum + count, 0);
  }

  /**
   * Count tokens in observations string
   */
  countObservations(observations: string): number {
    return this.countString(observations);
  }
}
