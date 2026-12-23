import type { WaitUntilFn } from '@mastra/core/channels';
import type { Tool } from '@mastra/core/tools';
import type { Context } from 'hono';

export interface ApiError extends Error {
  message: string;
  status?: number;
}

export type ServerBundleOptions = {
  studio?: boolean;
  isDev?: boolean;
  tools: Record<string, Tool>;
  browserStream?: boolean;
  /**
   * Platform `waitUntil` for runtimes that do not expose it on the request context (Vercel).
   * When omitted, the Hono adapter resolves it per request (Cloudflare Workers, Netlify).
   */
  waitUntil?: WaitUntilFn;
};

export type BodyLimitOptions = {
  maxSize: number;
  onError: (c: Context) => Response;
};
