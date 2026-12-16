import type { RequestContext } from '@mastra/core/request-context';

/**
 * Normalizes a route path to ensure consistent formatting.
 * - Removes leading/trailing whitespace
 * - Validates no path traversal (..), query strings (?), or fragments (#)
 * - Collapses multiple consecutive slashes
 * - Removes trailing slashes
 * - Ensures leading slash (unless empty)
 *
 * @param path - The route path to normalize
 * @returns The normalized path (empty string for root paths)
 * @throws Error if path contains invalid characters
 */
export function normalizeRoutePath(path: string): string {
  let normalized = path.trim();
  if (normalized.includes('..') || normalized.includes('?') || normalized.includes('#')) {
    throw new Error(`Invalid route path: "${path}". Path cannot contain '..', '?', or '#'`);
  }
  normalized = normalized.replace(/\/+/g, '/');
  if (normalized === '/' || normalized === '') {
    return '';
  }
  if (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (!normalized.startsWith('/')) {
    normalized = `/${normalized}`;
  }
  return normalized;
}

/**
 * Checks if a value is a "complex" type that needs JSON serialization for query params.
 * Complex types: objects (excluding Date), arrays
 * Primitive types: string, number, boolean, null, undefined, Date
 */
function isComplexValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (value instanceof Date) return false;
  return typeof value === 'object';
}

/**
 * Serializes a value for use in URL query parameters.
 * - Primitives (string, number, boolean): converted to string
 * - Date: converted to ISO string
 * - Complex types (objects, arrays): JSON-stringified
 */
function serializeQueryValue(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (isComplexValue(value)) {
    return JSON.stringify(value, (_key, val) => {
      // Handle Date objects inside nested structures
      if (val instanceof Date) {
        return val.toISOString();
      }
      return val;
    });
  }
  return String(value);
}

/**
 * Converts a nested params object to flat URL query parameters.
 *
 * This mirrors the server's `wrapSchemaForQueryParams` behavior:
 * - Flattens specified nested keys to top-level params
 * - JSON-stringifies complex values (objects, arrays)
 * - Converts primitives to strings
 * - Handles Date objects by converting to ISO strings
 *
 * @param params - The params object to convert
 * @param flattenKeys - Keys whose values should be flattened to top-level params
 *
 * @example
 * ```ts
 * toQueryParams(
 *   {
 *     pagination: { page: 0, perPage: 10 },
 *     filters: { spanType: 'agent_run', startedAt: { start: new Date() } },
 *     orderBy: { field: 'startedAt', direction: 'DESC' }
 *   },
 *   ['filters', 'pagination', 'orderBy']
 * )
 * // Returns: "page=0&perPage=10&spanType=agent_run&startedAt=%7B%22start%22%3A%222024-...%22%7D&field=startedAt&direction=DESC"
 * ```
 */
export function toQueryParams<T extends Record<string, unknown>>(params: T, flattenKeys: (keyof T)[] = []): string {
  const searchParams = new URLSearchParams();
  const keysToFlatten = flattenKeys as string[];

  function addParams(obj: Record<string, unknown>) {
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined || value === null) continue;

      // Flatten specified nested objects
      if (
        keysToFlatten.includes(key) &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        !(value instanceof Date)
      ) {
        addParams(value as Record<string, unknown>);
      } else {
        searchParams.set(key, serializeQueryValue(value));
      }
    }
  }

  addParams(params);
  return searchParams.toString();
}

/**
 * Parses a JSON string that may have been serialized with superjson.
 * superjson wraps values as `{json: ..., meta: ...}` — this unwraps to the inner value.
 * Also handles plain JSON strings for forward compatibility.
 * @throws {SyntaxError} if `value` is not valid JSON
 */
export function parseSuperJsonString(value: string): unknown {
  const parsed = JSON.parse(value);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'json' in parsed) {
    return parsed.json;
  }
  return parsed;
}

export function parseClientRequestContext(
  requestContext?: RequestContext | Record<string, any>,
): Record<string, any> | undefined {
  if (requestContext) {
    const prototype: object | null = Object.getPrototypeOf(requestContext);
    // A plain record has no prototype or inherits directly from its realm's Object.prototype.
    if (
      prototype !== null &&
      Object.getPrototypeOf(prototype) !== null &&
      'entries' in requestContext &&
      typeof requestContext.entries === 'function' &&
      'get' in requestContext &&
      typeof requestContext.get === 'function'
    ) {
      return Object.fromEntries(requestContext.entries());
    }
    return requestContext;
  }
  return undefined;
}

export function base64RequestContext(requestContext?: Record<string, any>): string | undefined {
  if (requestContext) {
    // Encode as UTF-8 bytes first so non-Latin1 characters (e.g. CJK, em-dashes)
    // don't cause btoa() to throw InvalidCharacterError.
    // Server-side decode already uses Buffer.from(str, 'base64').toString('utf-8').
    const bytes = new TextEncoder().encode(JSON.stringify(requestContext));
    return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
  }
  return undefined;
}

/**
 * Converts a request context to a query string
 * @param requestContext - The request context to convert
 * @param delimiter - The delimiter to use in the query string
 * @returns The query string
 */
export function requestContextQueryString(
  requestContext?: RequestContext | Record<string, any>,
  delimiter: string = '?',
): string {
  const requestContextParam = base64RequestContext(parseClientRequestContext(requestContext));
  if (!requestContextParam) return '';
  const searchParams = new URLSearchParams();
  searchParams.set('requestContext', requestContextParam);
  const queryString = searchParams.toString();
  return queryString ? `${delimiter}${queryString}` : '';
}

/**
 * Build a `?organizationId=...&projectId=...` query string fragment from
 * optional tenancy scope fields. Returns an empty string when neither field
 * is supplied so callers can safely concatenate it to a URL.
 */
export function buildTenancyQuery(tenancy?: { organizationId?: string; projectId?: string }): string {
  if (!tenancy) return '';
  const searchParams = new URLSearchParams();
  if (tenancy.organizationId) searchParams.set('organizationId', tenancy.organizationId);
  if (tenancy.projectId) searchParams.set('projectId', tenancy.projectId);
  const queryString = searchParams.toString();
  return queryString ? `?${queryString}` : '';
}

/**
 * Merges header records case-insensitively; later layers win and keep their casing.
 * Spreading would keep `Authorization` and `authorization` apart, and fetch joins them into "a, b".
 */
export function mergeHeaders(...layers: Array<Record<string, string> | undefined>): Record<string, string> {
  const merged: Record<string, string> = {};
  const namesByLowercase = new Map<string, string>();

  for (const layer of layers) {
    if (!layer) {
      continue;
    }

    for (const [name, value] of Object.entries(layer)) {
      const lowercase = name.toLowerCase();
      const previous = namesByLowercase.get(lowercase);

      if (previous !== undefined) {
        delete merged[previous];
      }

      namesByLowercase.set(lowercase, name);
      merged[name] = value;
    }
  }

  return merged;
}

/**
 * Merges multiple optional abort signals into one. Returns `undefined` when no
 * signals are provided, the single signal when only one is provided, and a
 * combined signal otherwise. Uses `AbortSignal.any` when available and falls
 * back to a manual listener merge for runtimes that lack it.
 */
export function mergeAbortSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const defined = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (defined.length === 0) return undefined;
  if (defined.length === 1) return defined[0];

  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(defined);
  }

  const controller = new AbortController();
  const alreadyAborted = defined.find(signal => signal.aborted);
  if (alreadyAborted) {
    controller.abort(alreadyAborted.reason);
    return controller.signal;
  }

  // Detach from every source on the first abort so long-lived signals (e.g. the
  // client-wide one) don't retain a listener + controller per merged request.
  const cleanup = () => {
    for (const signal of defined) {
      signal.removeEventListener('abort', onAbort);
    }
  };
  function onAbort(this: AbortSignal) {
    cleanup();
    controller.abort(this.reason);
  }
  for (const signal of defined) {
    signal.addEventListener('abort', onAbort);
  }
  return controller.signal;
}

/**
 * Whether an error carries an HTTP status that retrying cannot fix: any 4xx
 * client error (e.g. 401/403 auth failures) or 501 Not Implemented.
 */
export function isTerminalHttpError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'number' && ((status >= 400 && status < 500) || status === 501);
}

/**
 * Whether an error is the server's trace query execution timeout (504 with code
 * `TRACE_QUERY_EXECUTION_TIMEOUT`). Re-sending the same query hits the same
 * timeout budget, so retrying only repeats an expensive database query.
 * Plain 504s from proxies or gateways do not carry this code and stay retryable.
 */
export function isTraceQueryTimeoutError(error: unknown): boolean {
  const { status, body } = (error ?? {}) as { status?: unknown; body?: unknown };
  return status === 504 && (body as { code?: unknown } | null | undefined)?.code === 'TRACE_QUERY_EXECUTION_TIMEOUT';
}

/**
 * Whether a failed resubscribe should end a long-lived subscription instead of
 * retrying. Like {@link isTerminalHttpError}, but 408 Request Timeout and
 * 429 Too Many Requests stay retryable because they mean "try again later".
 */
export function isTerminalReconnectError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return isTerminalHttpError(error) && status !== 408 && status !== 429;
}
