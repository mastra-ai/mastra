import { z } from 'zod';
import type { PlatformApi } from '../provisioning/index';
import type { MemoryMessage, MemoryThread } from './client';

const DEFAULT_PAGE_SIZE = 20;

export interface MemoryPage {
  /** 0-based page this result holds. */
  page: number;
  perPage: number;
  /** More items exist after this page. */
  hasMore: boolean;
}

export interface MemoryThreadPage extends MemoryPage {
  threads: MemoryThread[];
}

export interface MemoryMessagePage extends MemoryPage {
  messages: MemoryMessage[];
}

const id = z.string().trim().min(1);
const paging = {
  page: z.number().int().min(0).optional(),
  perPage: z.number().int().min(1).max(200).optional(),
};
const threadsInput = z.object({ resourceId: id.optional(), ...paging });
const messagesInput = z.object({ ...paging, order: z.enum(['asc', 'desc']).optional() });

export interface ListMemoryThreadsOptions {
  /** Only threads this resource owns. */
  resourceId?: string;
  /** 0-based page. Defaults to 0. */
  page?: number;
  /** Threads per page, 1 to 200. Defaults to 20. */
  perPage?: number;
  signal?: AbortSignal;
}

export interface ListMemoryMessagesOptions {
  /** 0-based page. Defaults to 0. */
  page?: number;
  /** Messages per page, 1 to 200. Defaults to 20. */
  perPage?: number;
  /** `asc` reads oldest first. */
  order?: 'asc' | 'desc';
  signal?: AbortSignal;
}

/**
 * Read-only access to one hosted Memory instance's threads and messages, through the Platform's
 * project-scoped explorer. The Platform checks the instance belongs to the project and is ready.
 * Working memory, observations and writes are not available here.
 */
export class PlatformMemoryInspection {
  readonly instanceId: string;
  readonly #api: PlatformApi;
  readonly #projectId: string;

  constructor(api: PlatformApi, projectId: string, instanceId: string) {
    this.#api = api;
    this.#projectId = projectId;
    this.instanceId = id.parse(instanceId);
  }

  get #path() {
    return `/v1/server/projects/${encodeURIComponent(this.#projectId)}/memory/${encodeURIComponent(this.instanceId)}/threads`;
  }

  /** A page of the instance's threads, most recently updated first. */
  async listThreads(options: ListMemoryThreadsOptions = {}): Promise<MemoryThreadPage> {
    const { signal, ...input } = options;
    const { resourceId, page = 0, perPage = DEFAULT_PAGE_SIZE } = threadsInput.parse(input);
    const query = new URLSearchParams({ page: String(page), perPage: String(perPage) });
    if (resourceId) query.set('resourceId', resourceId);
    const result = await this.#api.request<{ threads: MemoryThread[]; hasMore: boolean }>(
      'GET',
      `${this.#path}?${query}`,
      undefined,
      { signal },
    );
    return { threads: result.threads, hasMore: result.hasMore, page, perPage };
  }

  /** A page of one thread's messages. */
  async listMessages(threadId: string, options: ListMemoryMessagesOptions = {}): Promise<MemoryMessagePage> {
    const thread = id.parse(threadId);
    const { signal, ...input } = options;
    const { page = 0, perPage = DEFAULT_PAGE_SIZE, order } = messagesInput.parse(input);
    const query = new URLSearchParams({ page: String(page), perPage: String(perPage) });
    if (order) query.set('order', order);
    const result = await this.#api.request<{ messages: MemoryMessage[]; hasMore: boolean }>(
      'GET',
      `${this.#path}/${encodeURIComponent(thread)}/messages?${query}`,
      undefined,
      { signal },
    );
    return { messages: result.messages, hasMore: result.hasMore, page, perPage };
  }
}
