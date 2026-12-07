/**
 * Claude Max OAuth Provider
 *
 * Uses OAuth tokens from AuthStorage to authenticate with Claude Max plan.
 * The OAuth endpoint requires a specific system message to be present.
 */

import { createAnthropic } from '@ai-sdk/anthropic';
import type { MastraModelConfig } from '@mastra/core/llm';
import { wrapLanguageModel } from 'ai';
import type { LanguageModelMiddleware } from 'ai';
import { ProviderAuthRequiredError, rejectUnauthorizedResponse } from '../auth/provider-auth-error.js';
import { AuthStorage } from '../auth/storage.js';
import type { CredentialStore } from '../auth/types.js';
import { runCatalogThinkingLevel } from '../thinking-catalog.js';
import { ANTHROPIC_PROMPT_CACHE_TTL } from './anthropic-prompt-cache.js';
import type { AnthropicPromptCacheScope } from './anthropic-prompt-cache.js';
import { ANTHROPIC_THINKING_BUDGET_TOKENS, getAnthropicThinkingCapability } from './anthropic-thinking.js';
import type { ThinkingLevel } from './openai-codex.js';

const PROVIDER_NAME = 'Anthropic';

// Required for Claude Max plan OAuth - the endpoint checks for this system message
const claudeCodeIdentity = "You are Claude Code, Anthropic's official CLI for Claude.";

// Betas required for Claude Max plan OAuth. Merged with (not replacing) any
// betas the AI SDK already set on the request — e.g. the SDK adds
// `server-side-fallback-2026-06-01` when `providerOptions.anthropic.fallbacks`
// is configured; dropping it makes the API reject the `fallbacks` body field
// with "Extra inputs are not permitted".
const OAUTH_REQUIRED_BETAS = [
  'oauth-2025-04-20',
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'fine-grained-tool-streaming-2025-05-14',
];

// Singleton auth storage instance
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

/**
 * Middleware that injects the Claude Code identity system message
 * Required for Claude Max OAuth authentication
 */
export const claudeCodeMiddleware: LanguageModelMiddleware = {
  specificationVersion: 'v4',
  transformParams: async ({ params }) => {
    // Prepend the Claude Code identity as the first system message
    const systemMessage = {
      role: 'system' as const,
      content: claudeCodeIdentity,
    };

    if (params.temperature) {
      delete params.topP;
    }

    return {
      ...params,
      prompt: [systemMessage, ...params.prompt],
    };
  },
};

const cacheControlOf = (providerOptions: any) =>
  providerOptions?.anthropic?.cacheControl ?? providerOptions?.anthropic?.cache_control;

const hasCacheMark = (providerOptions: any) => Boolean(cacheControlOf(providerOptions));

// Anthropic reads a mark without a TTL as 5m.
const ttlOf = (providerOptions: any): '5m' | '1h' => (cacheControlOf(providerOptions)?.ttl === '1h' ? '1h' : '5m');

const isCacheMarked = (message: any) =>
  hasCacheMark(message.providerOptions) ||
  (Array.isArray(message.content) && hasCacheMark(message.content.at(-1)?.providerOptions));

const MAX_ANTHROPIC_CACHE_MARKS = 4;

// A mark's place on the wire (tools at -1, then prompt messages, request-level caching last) and its TTL.
type CacheMark = { message: number; ttl: '5m' | '1h' };

// Finds marks the way the Anthropic adapter does: a part's own mark, else the message's mark on its last part.
const promptMarks = (prompt: any[]) =>
  prompt.flatMap((message, index): CacheMark[] => {
    if (!Array.isArray(message.content)) {
      return hasCacheMark(message.providerOptions) ? [{ message: index, ttl: ttlOf(message.providerOptions) }] : [];
    }
    const marks = message.content
      .filter((part: any) => hasCacheMark(part.providerOptions))
      .map((part: any): CacheMark => ({ message: index, ttl: ttlOf(part.providerOptions) }));
    if (!hasCacheMark(message.content.at(-1)?.providerOptions) && hasCacheMark(message.providerOptions)) {
      marks.push({ message: index, ttl: ttlOf(message.providerOptions) });
    }
    return marks;
  });

/**
 * Prompt caching middleware for Anthropic, for model calls that run without the main agent's
 * `AnthropicCacheProcessor` (subagents, the goal judge, observer, reflector, thread titles).
 *
 * Marks the last system message and, in `conversation` scope, the latest message. A message
 * the processor already marked keeps its mark, so the main agent's marks and TTL are unchanged.
 * Anthropic allows four marks per request, counting marks on the prompt, on tools and request-level
 * caching (`providerOptions.anthropic.cacheControl`); a mark that would make a fifth is left out.
 * Anthropic rejects a 1h mark after a 5m one, so a mark after an existing 5m mark is written as 5m, and a 5m mark
 * before an existing 1h mark is left out. Request-level caching marks the last block itself, and Anthropic rejects a
 * different TTL there, so with it on the latest message is left to it.
 */
export const createPromptCacheMiddleware = (scope: AnthropicPromptCacheScope): LanguageModelMiddleware => ({
  specificationVersion: 'v4',
  transformParams: async ({ params }) => {
    const prompt = [...params.prompt];

    // Marks a string message itself, or the last part of an array message.
    const addCacheToMessage = (msg: any, ttl: '5m' | '1h') => {
      const cacheControl = { type: 'ephemeral' as const, ttl };

      if (typeof msg.content === 'string') {
        return {
          ...msg,
          providerOptions: {
            ...msg.providerOptions,
            anthropic: { ...msg.providerOptions?.anthropic, cacheControl },
          },
        };
      }

      if (Array.isArray(msg.content) && msg.content.length > 0) {
        const content = [...msg.content];
        const lastPart = content[content.length - 1];
        content[content.length - 1] = {
          ...lastPart,
          providerOptions: {
            ...lastPart.providerOptions,
            anthropic: { ...lastPart.providerOptions?.anthropic, cacheControl },
          },
        };
        return { ...msg, content };
      }

      return msg;
    };

    const marks: CacheMark[] = [
      ...(params.tools ?? [])
        .filter((tool: any) => hasCacheMark(tool.providerOptions))
        .map((tool: any): CacheMark => ({ message: -1, ttl: ttlOf(tool.providerOptions) })),
      ...promptMarks(prompt),
      ...(hasCacheMark(params.providerOptions)
        ? [{ message: Number.MAX_SAFE_INTEGER, ttl: ttlOf(params.providerOptions) }]
        : []),
    ];
    const markAt = (index: number) => {
      if (marks.length >= MAX_ANTHROPIC_CACHE_MARKS || isCacheMarked(prompt[index])) return;
      // Anthropic rejects a 1h mark after a 5m one: after a 5m mark write 5m, and leave out a 5m mark before a 1h one.
      let ttl: '5m' | '1h' = scope === 'conversation' ? ANTHROPIC_PROMPT_CACHE_TTL : '5m';
      if (marks.some(mark => mark.ttl === '5m' && mark.message <= index)) ttl = '5m';
      if (ttl === '5m' && marks.some(mark => mark.ttl === '1h' && mark.message > index)) return;
      prompt[index] = addCacheToMessage(prompt[index], ttl);
      marks.push({ message: index, ttl });
    };

    const lastSystemIdx = prompt.findLastIndex((message: any) => message.role === 'system');
    if (lastSystemIdx >= 0) markAt(lastSystemIdx);

    const lastIdx = prompt.length - 1;
    // Request-level caching marks the last block itself, and Anthropic rejects a mark there with a different TTL.
    const automaticCaching = hasCacheMark(params.providerOptions);
    if (scope === 'conversation' && lastIdx >= 0 && lastIdx !== lastSystemIdx && !automaticCaching) markAt(lastIdx);

    return { ...params, prompt };
  },
});

function runAnthropicRequestLevel(modelId: string, level: ThinkingLevel): ThinkingLevel {
  return runCatalogThinkingLevel(`anthropic/${modelId}`, level);
}

/**
 * Middleware that maps the session thinking level onto Anthropic extended
 * thinking. Returns `undefined` (no middleware) when the level is `off` or the
 * model doesn't support thinking, preserving the previous request shape.
 *
 * - Adaptive-era models (Sonnet 4.6+/Opus 4.6+): `thinking: adaptive` plus
 *   `output_config.effort`, the closest effort the model accepts.
 * - Budget-era models (Claude 3.7 – Opus 4.5): `thinking: enabled` with a
 *   `budget_tokens` value derived from the level.
 */
export function createAnthropicThinkingMiddleware(
  modelId: string,
  thinkingLevel?: ThinkingLevel,
): LanguageModelMiddleware | undefined {
  if (!thinkingLevel || thinkingLevel === 'off') return undefined;
  const capability = getAnthropicThinkingCapability(modelId);
  const level = runAnthropicRequestLevel(modelId, thinkingLevel);
  if (level === 'off') return undefined;

  return {
    specificationVersion: 'v4',
    transformParams: async ({ params }) => {
      const anthropicOptions = (params.providerOptions?.anthropic ?? {}) as Record<string, unknown>;
      // Don't override explicit per-request thinking configuration.
      if (anthropicOptions.thinking !== undefined || anthropicOptions.effort !== undefined) {
        return params;
      }

      // Anthropic rejects sampling parameters when thinking is enabled.
      delete params.temperature;
      delete params.topP;
      delete params.topK;

      params.providerOptions = {
        ...params.providerOptions,
        anthropic: {
          ...anthropicOptions,
          ...(capability === 'adaptive'
            ? { thinking: { type: 'adaptive', display: 'summarized' }, effort: level }
            : { thinking: { type: 'enabled', budgetTokens: ANTHROPIC_THINKING_BUDGET_TOKENS[level] } }),
        },
      } as typeof params.providerOptions;

      return params;
    },
  };
}

/**
 * Build a fetch function that handles Anthropic OAuth.
 * Preserves non-auth headers from init (critical for gateway auth header to survive
 * when used with the gateway). Strips `authorization` and `x-api-key`.
 */
export function buildAnthropicOAuthFetch(opts: { authStorage?: CredentialStore } = {}): typeof fetch {
  return (async (url: string | URL | Request, init?: Parameters<typeof fetch>[1]) => {
    const storage = opts.authStorage ?? getAuthStorage();
    storage.reload();

    const storedCred = storage.get('anthropic');
    if (storedCred?.type === 'api_key') {
      throw new Error('Anthropic API key credential is configured, but OAuth is required.');
    }

    const accessToken = await storage.getApiKey('anthropic');
    if (!accessToken) {
      throw storage.get('anthropic')?.type === 'oauth'
        ? ProviderAuthRequiredError.signInExpired(PROVIDER_NAME)
        : ProviderAuthRequiredError.notSignedIn(PROVIDER_NAME);
    }

    // Preserve Request headers and let explicit init headers override them.
    const headers = new Headers(url instanceof Request ? url.headers : undefined);
    if (init?.headers) new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    headers.delete('authorization');
    headers.delete('x-api-key');
    headers.set('Authorization', `Bearer ${accessToken}`);
    const requestBetas = (headers.get('anthropic-beta') ?? '')
      .split(',')
      .map(beta => beta.trim())
      .filter(Boolean);
    headers.set('anthropic-beta', Array.from(new Set([...OAUTH_REQUIRED_BETAS, ...requestBetas])).join(','));
    headers.set('anthropic-version', '2023-06-01');

    const requestUrl = url instanceof URL ? url.toString() : typeof url === 'string' ? url : url.url;
    try {
      return await rejectUnauthorizedResponse(await fetch(url, { ...init, headers }), {
        providerName: PROVIDER_NAME,
        requestUrl,
      });
    } catch (error) {
      if (error && typeof error === 'object') {
        Object.assign(error as Record<string, unknown>, { requestUrl });
      }
      throw error;
    }
  }) as typeof fetch;
}

/**
 * Creates an Anthropic model using Claude Max OAuth authentication
 * Uses OAuth tokens from AuthStorage (auto-refreshes when needed)
 */
export function opencodeClaudeMaxProvider(
  modelId: string = 'claude-sonnet-5-5',
  options?: {
    headers?: Record<string, string>;
    authStorage?: CredentialStore;
    thinkingLevel?: ThinkingLevel;
    promptCacheScope?: AnthropicPromptCacheScope;
  },
): MastraModelConfig {
  const headers = options?.headers;
  const thinkingMiddleware = createAnthropicThinkingMiddleware(modelId, options?.thinkingLevel);
  const middleware = [
    claudeCodeMiddleware,
    createPromptCacheMiddleware(options?.promptCacheScope ?? 'conversation'),
    ...(thinkingMiddleware ? [thinkingMiddleware] : []),
  ];

  // Test environment: use API key
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
    const anthropic = createAnthropic({
      apiKey: 'test-api-key',
      headers,
    });
    return wrapLanguageModel({
      model: anthropic(modelId),
      middleware,
    });
  }

  const anthropic = createAnthropic({
    apiKey: 'oauth-placeholder',
    headers,
    fetch: buildAnthropicOAuthFetch({ authStorage: options?.authStorage }) as any,
  });

  // Wrap with middleware to inject Claude Code identity and enable prompt caching
  return wrapLanguageModel({
    model: anthropic(modelId),
    middleware,
  });
}
