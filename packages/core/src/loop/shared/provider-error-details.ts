/**
 * Diagnostic fields of a provider HTTP failure (AI SDK `APICallError`).
 *
 * When a provider's error body doesn't match the shape the AI SDK expects, the
 * error `message` falls back to the HTTP status text ("Bad Request"), and the
 * real explanation is only in `responseBody`. These helpers pull out the fields
 * worth keeping without trusting the error object: getters may throw, fields
 * may be any type, and bodies may be huge.
 */

export const MAX_PERSISTED_RESPONSE_BODY_LENGTH = 2000;

export function capPersistedText(text: string): string {
  return text.length > MAX_PERSISTED_RESPONSE_BODY_LENGTH
    ? `${text.slice(0, MAX_PERSISTED_RESPONSE_BODY_LENGTH)}…`
    : text;
}

const REQUEST_ID_HEADERS = ['request-id', 'x-request-id'];

export type ProviderErrorDetails = {
  statusCode?: number;
  responseBody?: string;
  requestId?: string;
  modelId?: string;
};

function readField(error: object, field: string): unknown {
  try {
    return (error as Record<string, unknown>)[field];
  } catch {
    return undefined;
  }
}

export function readRequestId(headers: unknown): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  for (const header of REQUEST_ID_HEADERS) {
    const value = readField(headers, header);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

export function readRequestedModel(requestBody: unknown): string | undefined {
  if (!requestBody || typeof requestBody !== 'object') return undefined;
  const model = readField(requestBody, 'model');
  return typeof model === 'string' && model.trim() ? model.trim() : undefined;
}

export function readProviderErrorDetails(error: unknown): ProviderErrorDetails {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return {};

  const details: ProviderErrorDetails = {};

  const statusCode = readField(error, 'statusCode');
  if (typeof statusCode === 'number' && Number.isInteger(statusCode)) details.statusCode = statusCode;

  const responseBody = readField(error, 'responseBody');
  if (typeof responseBody === 'string' && responseBody.trim()) {
    details.responseBody = capPersistedText(responseBody);
  }

  const requestId = readRequestId(readField(error, 'responseHeaders'));
  if (requestId) details.requestId = requestId;

  const modelId = readRequestedModel(readField(error, 'requestBodyValues'));
  if (modelId) details.modelId = modelId;

  return details;
}

/**
 * The provider's own explanation from a response body: `error.message` (Anthropic,
 * OpenAI), a top-level `message` or string `detail` (FastAPI backends such as the
 * ChatGPT Codex endpoint), or the raw text when the body isn't JSON.
 */
function structuredExplanation(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const error = readField(value, 'error');
  const nested = error && typeof error === 'object' ? readField(error, 'message') : error;
  for (const candidate of [nested, readField(value, 'message'), readField(value, 'detail')]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function jsonExplanation(body: string): string | undefined {
  try {
    return structuredExplanation(JSON.parse(body));
  } catch {
    return undefined;
  }
}

export function readStructuredProviderExplanation(error: object): string | undefined {
  const data = structuredExplanation(readField(error, 'data'));
  if (data) return data;
  const body = readField(error, 'responseBody');
  return typeof body === 'string' ? jsonExplanation(body) : undefined;
}

function providerExplanation(responseBody: string): string {
  return jsonExplanation(responseBody) ?? responseBody.trim();
}

/**
 * Human-readable one-liner for a provider HTTP failure, at most `maxLength`
 * characters, or undefined when the error carries no HTTP details. Example:
 * `Bad Request (HTTP 400): prompt is too long (request id req_123)`.
 *
 * The explanation is parsed from the full body (a truncated JSON body would not
 * parse), and the request id is always kept when the text has to be shortened.
 */
export function describeProviderError(message: string, error: unknown, maxLength: number): string | undefined {
  const details = readProviderErrorDetails(error);
  if (details.statusCode === undefined && details.responseBody === undefined) return undefined;

  let text = message;
  if (details.statusCode !== undefined) text += ` (HTTP ${details.statusCode})`;

  if (details.responseBody !== undefined) {
    const explanation = providerExplanation(readField(error as object, 'responseBody') as string);
    if (explanation && explanation !== message) text += `: ${explanation}`;
  } else if (details.statusCode !== undefined) {
    text += ': empty response body';
  }

  const suffix = details.requestId ? ` (request id ${details.requestId})` : '';
  const room = Math.max(0, maxLength - suffix.length);
  if (text.length > room) text = `${text.slice(0, Math.max(0, room - 1))}…`;
  return text + suffix;
}
