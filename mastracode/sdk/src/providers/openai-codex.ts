/**
 * OpenAI Codex OAuth Provider
 *
 * Uses OAuth tokens from AuthStorage to authenticate with ChatGPT Plus/Pro subscription.
 * This allows access to OpenAI models through the ChatGPT OAuth flow.
 *
 * Inspired by opencode's Codex plugin implementation:
 * https://github.com/sst/opencode/blob/main/packages/opencode/src/plugin/codex.ts
 */

import { createOpenAI } from '@ai-sdk/openai';
import type { MastraModelConfig } from '@mastra/core/llm';
import { wrapLanguageModel } from 'ai';
import type { LanguageModelMiddleware } from 'ai';
import { ProviderAuthRequiredError, rejectUnauthorizedResponse } from '../auth/provider-auth-error.js';
import { AuthStorage } from '../auth/storage.js';
import type { CredentialStore } from '../auth/types.js';
import { runCatalogThinkingLevel } from '../thinking-catalog.js';
import type { ThinkingLevelSetting } from '../thinking.js';
import { readCodexSpeedTiers } from './codex-catalog.js';
import type { CodexSpeedTiers } from './codex-catalog.js';
import type { CodexServiceTier } from './model-ids.js';
export { supportsMaxReasoningEffort } from '../thinking.js';

// Codex API endpoint (not standard OpenAI API)
const CODEX_API_ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses';
const CODEX_ORIGINATOR = 'mastracode';
const CODEX_USER_AGENT = 'mastracode';
const CODEX_PROVIDER_NAME = 'OpenAI Codex';

// Singleton auth storage instance (shared with claude-max.ts)
let authStorageInstance: AuthStorage | null = null;

/**
 * Get or create the shared AuthStorage instance
 */
export function getAuthStorage(): AuthStorage {
  if (!authStorageInstance) {
    authStorageInstance = new AuthStorage();
  }
  return authStorageInstance;
}

/**
 * Set a custom AuthStorage instance (useful for TUI integration)
 */
export function setAuthStorage(storage: AuthStorage | undefined): void {
  authStorageInstance = storage ?? null;
}

// Default instructions for Codex API (required)
const CODEX_INSTRUCTIONS = `You are an interactive CLI tool that helps users with software engineering tasks. Use the instructions below and the tools available to you to assist the user.

IMPORTANT: You should be concise, direct, and helpful. Focus on solving the user's problem efficiently.`;

export type ThinkingLevel = ThinkingLevelSetting;

const GPT5_MODEL_RE = /^gpt-5(?:\.|-|$)/;

export function getEffectiveThinkingLevel(modelId: string, level: ThinkingLevel): ThinkingLevel {
  // GPT-5.* models on Codex require at least low reasoning.
  const requestedLevel = GPT5_MODEL_RE.test(modelId) && level === 'off' ? 'low' : level;
  return runCatalogThinkingLevel(`openai/${modelId}`, requestedLevel);
}

// Map thinkingLevel state values to OpenAI reasoningEffort values.
// undefined means omit the parameter (no reasoning). Model-dependent fitting
// happens in getEffectiveThinkingLevel before this lookup.
export const THINKING_LEVEL_TO_REASONING_EFFORT: Record<ThinkingLevel, string | undefined> = {
  off: undefined,
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

/**
 * Create Codex middleware with the given reasoning effort level.
 */
export function createCodexMiddleware(
  reasoningEffort?: string,
  oauthOptions?: { serviceTier?: CodexServiceTier },
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => {
      // Remove topP if temperature is set (OpenAI doesn't like both)
      if (params.temperature !== undefined && params.temperature !== null) {
        delete params.topP;
      }

      const tier = oauthOptions && (oauthOptions.serviceTier ?? params.providerOptions?.mastracode?.codexServiceTier);
      // Fast goes out as OpenAI's `priority`; Ultrafast goes out under its own id, and the request fetch drops it unless
      // the account's catalog advertises it for the model.
      const wireTier = tier === 'fast' ? 'priority' : tier === 'ultrafast' ? 'ultrafast' : undefined;
      // Codex API requires specific settings via providerOptions
      // Use type assertion to satisfy JSONValue constraints
      params.providerOptions = {
        ...params.providerOptions,
        openai: {
          ...(params.providerOptions?.openai ?? {}),
          instructions: CODEX_INSTRUCTIONS,
          // Codex API requires store to be false
          store: false,
          // Enable reasoning for Codex models — without this, the model
          // skips the reasoning/action phase and goes straight to final_answer,
          // resulting in narration instead of tool calls.
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(wireTier ? { serviceTier: wireTier } : {}),
        },
      } as typeof params.providerOptions;

      return params;
    },
  };
}

/**
 * The thread a model request belongs to, from the `x-thread-id` header that
 * model resolution adds for requests made inside a thread.
 */
export function getRequestThreadId(headers?: Record<string, string>): string | undefined {
  if (!headers) return undefined;
  for (const name in headers) {
    if (name.toLowerCase() === 'x-thread-id') return headers[name] || undefined;
  }
  return undefined;
}

/**
 * Create middleware that sends `prompt_cache_key` on OpenAI Responses requests.
 *
 * OpenAI routes a cached prompt by a hash of its start plus this key. Every
 * Mastra Code prompt starts with the same system prompt, so without a key all
 * threads compete for the same cache slot and consecutive steps of one run often
 * land on a machine that doesn't hold their prefix. Keying by thread keeps each
 * thread's requests together. A key the caller already set wins.
 */
export function createPromptCacheKeyMiddleware(promptCacheKey?: string): LanguageModelMiddleware | undefined {
  if (!promptCacheKey) return undefined;
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => {
      params.providerOptions = {
        ...params.providerOptions,
        openai: {
          promptCacheKey,
          ...(params.providerOptions?.openai ?? {}),
        },
      } as typeof params.providerOptions;

      return params;
    },
  };
}

/**
 * Create middleware that forwards a resolved reasoning effort to an
 * OpenAI-compatible provider as `providerOptions[providerKey].reasoningEffort`.
 *
 * Returns `undefined` when `reasoningEffort` is unset so callers wrap nothing
 * (e.g. thinking level `off`), leaving the wire request without a
 * `reasoning_effort` field. Unlike {@link createCodexMiddleware}, it does not
 * inject Codex-only options (instructions/store); it only sets reasoning
 * effort, keyed by the caller-supplied provider id.
 */
export function createReasoningEffortMiddleware(
  providerKey: string,
  reasoningEffort?: string,
): LanguageModelMiddleware | undefined {
  if (!reasoningEffort) return undefined;
  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => {
      params.providerOptions = {
        ...params.providerOptions,
        [providerKey]: {
          ...(params.providerOptions?.[providerKey] ?? {}),
          reasoningEffort,
        },
      } as typeof params.providerOptions;

      return params;
    },
  };
}

/**
 * Get a live OAuth bearer token for the Codex OAuth credential.
 *
 * Refreshes the token if it's expired, and returns the credential's
 * accountId alongside the access token. Throws if the user isn't logged in
 * or if the refresh fails.
 *
 * This is the only piece of Codex auth that is genuinely shared between
 * the main agent's fetch (`buildOpenAICodexOAuthFetch`) and the Stagehand
 * fetch (`buildCodexStagehandFetch`).
 */
export type CodexBearer = { accessToken: string; accountId: string | undefined };

async function getCodexBearer(authStorage?: CredentialStore): Promise<CodexBearer> {
  const storage = authStorage ?? getAuthStorage();
  storage.reload();

  let cred = storage.get('openai-codex');
  if (!cred || cred.type !== 'oauth') {
    throw ProviderAuthRequiredError.notSignedIn(CODEX_PROVIDER_NAME);
  }

  if (storage.getOAuthCredential) {
    cred = await storage.getOAuthCredential('openai-codex');
    if (!cred) throw ProviderAuthRequiredError.signInExpired(CODEX_PROVIDER_NAME);
  } else if (Date.now() >= cred.expires) {
    const refreshedToken = await storage.getApiKey('openai-codex');
    if (!refreshedToken) throw ProviderAuthRequiredError.signInExpired(CODEX_PROVIDER_NAME);
    storage.reload();
    const reloaded = storage.get('openai-codex');
    if (!reloaded || reloaded.type !== 'oauth') {
      throw ProviderAuthRequiredError.notSignedIn(CODEX_PROVIDER_NAME);
    }
    cred = { ...reloaded, access: refreshedToken };
  }

  return { accessToken: cred.access, accountId: (cred as any).accountId as string | undefined };
}

/** Which speed tiers each model advertises to the signed-in Codex account, or undefined when that cannot be read. */
export function readCodexAccountSpeedTiers(
  authStorage?: CredentialStore,
  options?: { catalogUrl?: string; waitMs?: number },
): Promise<CodexSpeedTiers | undefined> {
  return readCodexSpeedTiers({
    bearer: () => getCodexBearer(authStorage),
    catalogUrl: options?.catalogUrl,
    waitMs: options?.waitMs,
  });
}

/**
 * Ultrafast is advertised per account. Send it only if the account's catalog lists it for this model; otherwise drop it
 * and let the request run at the model's default speed, as Codex does.
 */
export async function dropUnadvertisedUltrafast(
  body: string,
  authStorage?: CredentialStore,
  options?: { catalogUrl?: string },
): Promise<string> {
  let request: { model?: unknown; service_tier?: unknown };
  try {
    request = JSON.parse(body);
  } catch {
    return body;
  }
  if (request?.service_tier !== 'ultrafast') return body;
  const tiers = await readCodexAccountSpeedTiers(authStorage, options);
  if (typeof request.model === 'string' && tiers?.get(request.model)?.has('ultrafast')) return body;
  const { service_tier: _dropped, ...rest } = request;
  return JSON.stringify(rest);
}

/**
 * Make a Responses request body safe for Codex's stateless (`store: false`) mode.
 *
 * AI SDK replays earlier output items with their server ids (`rs_…`, `msg_…`,
 * `fc_…`) even when `store` is false. Codex looks those ids up and answers
 * 404 `Item with id 'rs_…' not found` once its short-lived item cache has
 * expired, so every later request in the thread fails the same way. Like the
 * Codex CLI, send items without ids (the encrypted reasoning content carries the
 * reasoning chain) and drop `item_reference`s, which can never resolve.
 */
export function stripCodexInputItemIds(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return body;
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { input?: unknown }).input)) return body;
  const request = parsed as { store?: unknown; input: unknown[] };
  if (request.store !== false) return body;

  request.input = request.input.flatMap(item => {
    if (!item || typeof item !== 'object') return [item];
    const { id: _id, ...rest } = item as Record<string, unknown>;
    if (rest.type === 'item_reference') return [];
    return [rest];
  });
  return JSON.stringify(request);
}

/**
 * Build a fetch function that handles OpenAI Codex OAuth.
 * Preserves non-authorization headers from init.
 * When rewriteUrl is true (default), rewrites /v1/responses and /chat/completions
 * to the Codex API endpoint. Set rewriteUrl: false for gateway usage where the
 * SDK already targets the correct URL.
 */
export function buildOpenAICodexOAuthFetch(
  opts: { authStorage?: CredentialStore; rewriteUrl?: boolean; catalogUrl?: string } = {},
): typeof fetch {
  return (async (url: string | URL | Request, init?: Parameters<typeof fetch>[1]) => {
    const { accessToken, accountId } = await getCodexBearer(opts.authStorage);
    const { headers: initHeaders, ...requestInit } = init ?? {};
    const request = new Request(url, requestInit);

    // Preserve Request headers and let explicit init headers override them.
    const headers = new Headers(url instanceof Request ? url.headers : undefined);
    if (initHeaders) new Headers(initHeaders).forEach((value, key) => headers.set(key, value));
    headers.delete('authorization');
    headers.delete('x-api-key');
    headers.set('Authorization', `Bearer ${accessToken}`);
    if (!headers.has('originator')) {
      headers.set('originator', CODEX_ORIGINATOR);
    }
    if (!headers.has('User-Agent')) {
      headers.set('User-Agent', CODEX_USER_AGENT);
    }
    if (accountId) {
      headers.set('ChatGPT-Account-ID', accountId);
    }
    // Codex CLI sends its session on every request; send the thread the same way.
    const threadId = headers.get('x-thread-id');
    if (threadId) {
      if (!headers.has('session-id')) headers.set('session-id', threadId);
      if (!headers.has('thread-id')) headers.set('thread-id', threadId);
    }

    // URL rewriting — only when rewriteUrl !== false
    const parsed = new URL(request.url);
    const shouldRewrite =
      opts.rewriteUrl !== false &&
      (parsed.pathname.includes('/v1/responses') || parsed.pathname.includes('/chat/completions'));
    const finalUrl = shouldRewrite ? new URL(CODEX_API_ENDPOINT) : parsed;

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
    // Only JSON bodies are rewritten; anything else (e.g. multipart uploads) streams through untouched.
    const mediaType = headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    const isJson = mediaType === 'application/json';
    let body: RequestInit['body'];
    if (hasBody && isJson) {
      body = await dropUnadvertisedUltrafast(stripCodexInputItemIds(await request.text()), opts.authStorage, {
        catalogUrl: opts.catalogUrl,
      });
      headers.delete('content-length');
    } else if (hasBody) {
      body = request.body!;
    }
    const finalRequest = new Request(finalUrl, {
      method: request.method,
      headers,
      body,
      signal: request.signal,
      redirect: request.redirect,
      integrity: request.integrity,
      ...(body instanceof ReadableStream ? ({ duplex: 'half' } as RequestInit) : {}),
    });
    try {
      return await rejectUnauthorizedResponse(await fetch(finalRequest), {
        providerName: CODEX_PROVIDER_NAME,
        requestUrl: finalUrl.toString(),
      });
    } catch (error) {
      if (error && typeof error === 'object') {
        Object.assign(error as Record<string, unknown>, {
          requestUrl: finalUrl.toString(),
        });
      }
      throw error;
    }
  }) as typeof fetch;
}

/**
 * Build a fetch function for Stagehand-on-Codex.
 *
 * The Codex backend has two requirements that AI SDK's non-streaming
 * `generateText` path doesn't naturally satisfy:
 *
 *   1. `stream: true` must be set on every request body.
 *   2. The response is delivered as Server-Sent Events; AI SDK's
 *      non-streaming code path expects a single JSON body.
 *
 * This fetch forces streaming on the outgoing request, collects the SSE
 * events, and synthesizes the non-streaming JSON shape that
 * `@ai-sdk/openai`'s Responses API parser expects.
 *
 * Headers, OAuth refresh, and URL targeting are handled by the caller via
 * `baseURL` / `headers` on the AI SDK provider; this fetch only injects the
 * live OAuth bearer per call.
 */
export function buildCodexStagehandFetch(authStorage: AuthStorage): typeof fetch {
  return (async (url: string | URL | Request, init?: Parameters<typeof fetch>[1]) => {
    // Refresh + inject the OAuth bearer per call.
    const { accessToken } = await getCodexBearer(authStorage);
    const { headers: initHeaders, ...requestInit } = init ?? {};
    const request = new Request(url, requestInit);
    const headers = new Headers(url instanceof Request ? url.headers : undefined);
    if (initHeaders) new Headers(initHeaders).forEach((value, key) => headers.set(key, value));
    headers.delete('authorization');
    headers.delete('x-api-key');
    headers.set('Authorization', `Bearer ${accessToken}`);
    headers.set('Accept', 'text/event-stream');

    // Stagehand sends JSON; force stream: true while preserving Request bodies.
    let body = await request.clone().text();
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      parsed.stream = true;
      body = JSON.stringify(parsed);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    } catch {
      // Not JSON; leave as-is.
    }

    const upstream = await fetch(
      new Request(request, {
        headers,
        ...(request.method === 'GET' || request.method === 'HEAD' ? {} : { body }),
      }),
    );
    if (!upstream.ok) return upstream;

    // Aggregate SSE -> synthesized non-streaming Response
    const aggregated = await aggregateCodexStream(upstream);
    return new Response(aggregated, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

/**
 * Read an SSE Response and reduce it to a single JSON string matching the
 * non-streaming OpenAI Responses-API shape.
 *
 * Event vocabulary we care about (per OpenAI Responses API streaming):
 *   - response.created         → carries `response` object (id, model, usage stub)
 *   - response.output_item.added/done → output items (message, reasoning, etc.)
 *   - response.output_text.delta → text chunks
 *   - response.completed       → final `response` snapshot incl. usage
 *   - response.error / error   → bubble up as a thrown body
 *
 * Reasoning events (`response.reasoning_summary.*`) are intentionally ignored
 * for the non-streaming text response.
 */
async function aggregateCodexStream(response: Response): Promise<string> {
  if (!response.body) {
    throw new Error('Codex streaming response had no body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  let finalResponse: any = null;
  let createdResponse: any = null;
  // Track output_items by index so we can rebuild the final array
  const items = new Map<number, any>();
  // Accumulate output_text deltas keyed by item_index + content_index
  const textBuffers = new Map<string, string>();

  const handleEvent = (event: { event?: string; data?: string }) => {
    if (!event.data || event.data === '[DONE]') return;
    let payload: any;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    const type: string = payload.type ?? event.event ?? '';

    switch (type) {
      case 'response.created': {
        createdResponse = payload.response ?? createdResponse;
        break;
      }
      case 'response.output_item.added': {
        if (typeof payload.output_index === 'number' && payload.item) {
          items.set(payload.output_index, payload.item);
        }
        break;
      }
      case 'response.output_item.done': {
        if (typeof payload.output_index === 'number' && payload.item) {
          items.set(payload.output_index, payload.item);
        }
        break;
      }
      case 'response.output_text.delta': {
        const key = `${payload.output_index}:${payload.content_index ?? 0}`;
        textBuffers.set(key, (textBuffers.get(key) ?? '') + (payload.delta ?? ''));
        break;
      }
      case 'response.completed': {
        finalResponse = payload.response ?? finalResponse;
        break;
      }
      case 'response.error':
      case 'error': {
        throw new Error(`Codex stream error: ${JSON.stringify(payload.error ?? payload)}`);
      }
      default:
        // Ignore reasoning / unknown events
        break;
    }
  };

  // SSE parser: events separated by blank line; lines like "event: x" / "data: y"
  // Normalize CRLF→LF so \r\n\r\n event boundaries parse correctly (SSE spec allows CRLF).
  const processChunk = (chunk: string) => {
    buffer += chunk.replace(/\r\n/g, '\n');
    let sepIdx: number;
    while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
      const raw = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      const event: { event?: string; data?: string } = {};
      const dataLines: string[] = [];
      for (const line of raw.split('\n')) {
        if (line.startsWith('event:')) {
          event.event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length > 0) {
        event.data = dataLines.join('\n');
      }
      handleEvent(event);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      processChunk(decoder.decode(value, { stream: true }));
    }
    processChunk(decoder.decode());
  } finally {
    reader.releaseLock();
  }

  // Stitch accumulated text deltas back into their items
  const base = finalResponse ?? createdResponse ?? { output: [] };
  const finalItems = Array.from(items.entries())
    .sort(([a], [b]) => a - b)
    .map(([index, item]) => {
      // Patch message-type items' content text using buffered deltas
      if (item?.type === 'message' && Array.isArray(item.content)) {
        item.content = item.content.map((c: any, ci: number) => {
          const key = `${index}:${ci}`;
          if (textBuffers.has(key)) {
            return { ...c, text: textBuffers.get(key) };
          }
          return c;
        });
      }
      return item;
    });

  base.output = finalItems.length > 0 ? finalItems : (base.output ?? []);

  return JSON.stringify(base);
}

/**
 * Creates an OpenAI model using ChatGPT OAuth authentication
 * Uses OAuth tokens from AuthStorage (auto-refreshes when needed)
 *
 * IMPORTANT: This uses the Codex API endpoint, not the standard OpenAI API.
 * URLs are rewritten from /v1/responses or /chat/completions to the Codex endpoint.
 */
export function openaiCodexProvider(
  modelId: string = 'codex-mini-latest',
  options?: {
    thinkingLevel?: ThinkingLevel;
    headers?: Record<string, string>;
    authStorage?: CredentialStore;
    serviceTier?: CodexServiceTier;
  },
): MastraModelConfig {
  const requestedLevel: ThinkingLevel = options?.thinkingLevel ?? 'medium';
  const effectiveLevel = getEffectiveThinkingLevel(modelId, requestedLevel);
  const reasoningEffort = THINKING_LEVEL_TO_REASONING_EFFORT[effectiveLevel];
  const headers = options?.headers;
  const promptCacheKeyMiddleware = createPromptCacheKeyMiddleware(getRequestThreadId(headers));
  const useTestApiKey = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  const middleware = [
    createCodexMiddleware(reasoningEffort, { serviceTier: options?.serviceTier }),
    ...(promptCacheKeyMiddleware ? [promptCacheKeyMiddleware] : []),
  ];

  const baseURL = process.env.OPENAI_BASE_URL;

  // Test environment: use API key
  if (useTestApiKey) {
    const openai = createOpenAI({
      apiKey: 'test-api-key',
      baseURL,
      headers,
    });
    return wrapLanguageModel({
      model: openai.responses(modelId),
      middleware,
    });
  }

  const openai = createOpenAI({
    apiKey: 'oauth-dummy-key',
    baseURL,
    headers,
    fetch: buildOpenAICodexOAuthFetch({ authStorage: options?.authStorage }) as any,
  });

  // Use the responses API for Codex models
  // Wrap with middleware
  return wrapLanguageModel({
    model: openai.responses(modelId),
    middleware,
  });
}
