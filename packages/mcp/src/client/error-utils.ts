/**
 * Whether a failed MCP call is worth one transport reconnect and retry.
 *
 * Qualifying failures are a detached SDK client, an HTTP 400/401/403/404 from
 * the endpoint (a gateway or auth layer answering while the backend behind it
 * is unhealthy or the credentials went stale), or a dropped/refused connection.
 * The caller reconnects and retries once. Tool execution errors and JSON-RPC
 * protocol errors are never reconnectable.
 */
export function isReconnectableMCPError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  // Structured transport metadata wins over the message. Current MCP SDKs put
  // the response status on `SdkHttpError.status` (`data.status`, `statusCode`)
  // and a JSON-RPC error carries a numeric `code`, while the message text is
  // written by the server and can omit the status or quote a misleading one.
  const { httpStatus, code } = getMCPDiscoveryErrorDetails(error);
  if (typeof code === 'number') return false;
  if (httpStatus !== undefined) return REJECTED_BEFORE_DISPATCH_STATUSES.has(httpStatus);

  const errorMessage = error.message.toLowerCase();

  return (
    errorMessage.includes('not connected') ||
    errorMessage.includes('http 400') ||
    errorMessage.includes('http 401') ||
    errorMessage.includes('http 403') ||
    errorMessage.includes('http 404') ||
    errorMessage.includes('econnrefused') ||
    errorMessage.includes('fetch failed') ||
    errorMessage.includes('connection refused') ||
    errorMessage.includes('connection closed') ||
    errorMessage.includes('typeerror: terminated')
  );
}

const CONNECTION_NOT_ESTABLISHED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const REJECTED_BEFORE_DISPATCH_STATUSES = new Set([400, 401, 403, 404]);

/**
 * Whether a reconnectable failure proves the request never reached the server's
 * handler, so sending it again cannot repeat its effects.
 *
 * A reset socket (`fetch failed` with `UND_ERR_SOCKET`), a cut-off response
 * (`terminated`) or a closed transport (`Connection closed`) can all follow a
 * request the server already received and ran, so they return false.
 */
export function isUnsentRequestError(error: unknown): boolean {
  if (!isReconnectableMCPError(error)) return false;

  // A JSON-RPC error (numeric code) or an HTTP response came from the server, so its
  // structured status decides, whatever the message text quotes.
  const { httpStatus, code } = getMCPDiscoveryErrorDetails(error);
  if (typeof code === 'number') return false;
  if (httpStatus !== undefined) return REJECTED_BEFORE_DISPATCH_STATUSES.has(httpStatus);

  const message = (error as Error).message.toLowerCase();
  if (
    message.includes('not connected') ||
    message.includes('econnrefused') ||
    message.includes('connection refused') ||
    /\bhttp 40[0134]\b/.test(message)
  ) {
    return true;
  }

  return typeof code === 'string' && CONNECTION_NOT_ESTABLISHED_CODES.has(code);
}

/**
 * Whether the endpoint answered a request with HTTP 400/401/403/404.
 *
 * Such a response leaves the transport open. It can mean the session expired
 * (every request on it will now fail) or that a gateway or auth layer refused
 * only this request, so callers must confirm the connection is unusable before
 * replacing a transport other requests may still be using.
 */
export function isHttpRequestRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { httpStatus, code } = getMCPDiscoveryErrorDetails(error);
  if (typeof code === 'number') return false;
  if (httpStatus !== undefined) return REJECTED_BEFORE_DISPATCH_STATUSES.has(httpStatus);
  return /\bhttp 40[0134]\b/i.test(error.message);
}

const GATEWAY_UNAVAILABLE_STATUSES = new Set([502, 503, 504]);

/**
 * Whether a failed `tasks/get` poll should be retried while waiting out an outage.
 *
 * Adds HTTP 502/503/504 (a proxy or load balancer answering while the server
 * restarts or deploys) to the reconnectable failures. Kept separate from
 * {@link isReconnectableMCPError}: `tasks/get` is idempotent, but a `tools/call`
 * retried after a gateway 5xx could run its work twice.
 */
export function isRecoverableTaskPollError(error: unknown): boolean {
  if (isReconnectableMCPError(error)) return true;
  if (!(error instanceof Error)) return false;
  const { httpStatus } = getMCPDiscoveryErrorDetails(error);
  if (httpStatus !== undefined) return GATEWAY_UNAVAILABLE_STATUSES.has(httpStatus);
  return /\bhttp 50[234]\b/i.test(error.message);
}

/** Structured transport metadata for a failed aggregate MCP discovery. */
export interface MCPDiscoveryErrorDetails {
  /** Human-readable failure message. Includes `(HTTP nnn)` when an HTTP status is available. */
  message: string;
  /** HTTP response status reported by the MCP transport. */
  httpStatus?: number;
  /** Deepest error code in the cause chain, such as an MCP SDK, network, or application error code. */
  code?: string | number;
}

const MAX_DISCOVERY_ERROR_CAUSE_DEPTH = 8;

function isHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599;
}

function asErrorRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function getErrorProperty(record: Record<string, unknown> | undefined, property: string): unknown {
  if (!record) return undefined;

  try {
    return record[property];
  } catch {
    // Third-party errors can expose values through getters or Proxy traps.
    // Discovery error reporting must never turn one server failure into an
    // aggregate rejection merely because inspecting that failure throws.
    return undefined;
  }
}

function getErrorMessage(error: unknown): string {
  const message = getErrorProperty(asErrorRecord(error), 'message');
  if (typeof message === 'string') return message;

  try {
    return String(error);
  } catch {
    return 'Unknown error';
  }
}

/**
 * Preserve machine-readable transport metadata before aggregate discovery turns
 * a thrown error into its legacy per-server string.
 *
 * MCP SDK 2 keeps an HTTP response status on `SdkHttpError.status` while
 * `code` is a string SDK code. Older transports and wrappers have also used
 * `statusCode`; only explicit status fields are treated as HTTP metadata so a
 * numeric SDK or application `code` is not mislabeled. The walk is bounded and
 * cycle-safe because application errors may wrap arbitrary third-party causes.
 */
export function getMCPDiscoveryErrorDetails(error: unknown): MCPDiscoveryErrorDetails {
  let message = getErrorMessage(error);
  let httpStatus: number | undefined;
  let code: string | number | undefined;
  let current: unknown = error;
  const seen = new Set<unknown>();

  for (
    let depth = 0;
    depth < MAX_DISCOVERY_ERROR_CAUSE_DEPTH && current !== undefined && current !== null && !seen.has(current);
    depth++
  ) {
    seen.add(current);
    const record = asErrorRecord(current);
    if (!record) break;

    const data = asErrorRecord(getErrorProperty(record, 'data'));
    if (httpStatus === undefined) {
      for (const candidate of [
        getErrorProperty(record, 'status'),
        getErrorProperty(record, 'statusCode'),
        getErrorProperty(data, 'status'),
        getErrorProperty(data, 'statusCode'),
      ]) {
        if (isHttpStatus(candidate)) {
          httpStatus = candidate;
          break;
        }
      }
    }

    for (const candidate of [getErrorProperty(record, 'code'), getErrorProperty(data, 'code')]) {
      if (typeof candidate !== 'string' && typeof candidate !== 'number') continue;
      // A numeric code is a JSON-RPC protocol code: it proves the server's handler ran and is
      // exactly what isReconnectableMCPError and isUnsentRequestError test for, so it must not
      // be replaced by a string SDK/application code — including one carried in `data`.
      if (typeof code === 'number' && typeof candidate !== 'number') continue;
      // Otherwise prefer the deepest code: outer Mastra errors describe the aggregate
      // operation, while the innermost SDK/network code classifies the cause.
      code = candidate;
    }

    current = getErrorProperty(record, 'cause');
  }

  if (httpStatus !== undefined && !message.includes(`(HTTP ${httpStatus})`)) {
    message += ` (HTTP ${httpStatus})`;
  }

  return {
    message,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}
