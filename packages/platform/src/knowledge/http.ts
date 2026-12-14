import type { PlatformAccessToken } from '@mastra/platform-workspace';

const REQUEST_TIMEOUT_MS = 30_000;

/** The Knowledge API: the given URL, else `MASTRA_KNOWLEDGE_API_URL`, else the hosted service. */
export function knowledgeApiUrl(apiUrl?: string): string {
  return apiUrl ?? (process.env.MASTRA_KNOWLEDGE_API_URL?.trim() || undefined) ?? 'https://knowledge-api.mastra.ai';
}

/** A Knowledge service request that failed, with the service's status and its own explanation. */
export class KnowledgeRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'KnowledgeRequestError';
    this.status = status;
  }

  /** Builds the error from a failed response, reading the service's problem detail when there is one. */
  static async from(response: Response, action: string): Promise<KnowledgeRequestError> {
    const text = await response.text().catch(() => '');
    let detail: string | undefined;
    try {
      const body = JSON.parse(text) as { detail?: unknown; title?: unknown; error?: unknown };
      const found = [body.detail, body.error, body.title].find(value => typeof value === 'string' && value);
      detail = found as string | undefined;
    } catch {
      detail = undefined;
    }
    return new KnowledgeRequestError(
      response.status,
      `${action} failed (${response.status})${detail ? `: ${detail.slice(0, 500)}` : ''}`,
    );
  }
}

export interface KnowledgeHttpOptions {
  apiUrl: string;
  instanceId: string;
  token: PlatformAccessToken;
  /** When set, every request first checks that the instance belongs to this project. */
  projectId?: string;
  fetch?: typeof fetch;
}

/**
 * The one way this package reaches the Knowledge service: bearer auth from the token (a getter is
 * called before every request), the configured fetch, a 30s deadline joined with the caller's signal,
 * and no redirects, so a redirect can neither carry the token elsewhere nor escape the instance path.
 */
export class KnowledgeHttp {
  readonly endpoint: string;
  readonly #options: KnowledgeHttpOptions;
  #verified: Promise<void> | undefined;

  constructor(options: KnowledgeHttpOptions) {
    this.#options = options;
    this.endpoint = `${options.apiUrl.replace(/\/$/, '')}/v1/knowledge/${encodeURIComponent(options.instanceId)}`;
  }

  async send(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
  ): Promise<Response> {
    await this.#verify(init.signal);
    return this.#fetch(path, init);
  }

  /**
   * A token can reach several projects, and the service only checks that the caller may read the
   * instance, so a project's handle confirms the instance is the project's before reading anything.
   * Only a confirmed answer is kept; a failed check is asked again next time.
   */
  #verify(signal: AbortSignal | undefined): Promise<void> {
    const projectId = this.#options.projectId;
    if (!projectId) return Promise.resolve();
    this.#verified ??= this.#describe(projectId, signal).catch(error => {
      this.#verified = undefined;
      throw error;
    });
    return this.#verified;
  }

  async #describe(projectId: string, signal: AbortSignal | undefined): Promise<void> {
    const response = await this.#fetch('', { signal });
    if (!response.ok) {
      throw await KnowledgeRequestError.from(response, `Checking Knowledge instance ${this.#options.instanceId}`);
    }
    const text = await response.text();
    let owner: unknown;
    try {
      owner = (JSON.parse(text) as { projectId?: unknown }).projectId;
    } catch {
      owner = undefined;
    }
    if (owner !== projectId) {
      throw new KnowledgeRequestError(
        404,
        `Knowledge instance ${this.#options.instanceId} does not belong to project ${projectId}`,
      );
    }
  }

  async #fetch(
    path: string,
    init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
  ): Promise<Response> {
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const getToken = this.#options.token;
    const token = typeof getToken === 'function' ? await getToken() : getToken;
    signal.throwIfAborted();
    return (this.#options.fetch ?? fetch)(`${this.endpoint}${path}`, {
      method: init.method ?? 'GET',
      headers: { authorization: `Bearer ${token}`, ...init.headers },
      body: init.body,
      signal,
      redirect: 'error',
    });
  }
}
