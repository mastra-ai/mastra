/** `ProviderAuthRequiredError.name` in the code SDK; `run-error.test.ts` in Factory keeps them equal. */
export const PROVIDER_AUTH_REQUIRED_ERROR = 'ProviderAuthRequiredError';
import {
  classifyProviderError,
  PROVIDER_CALL_ERROR_NAME,
  providerErrorReason,
  providerModelId,
} from '@mastra/core/error';
import { MASTRA_GATEWAY_PREFIX } from '@mastra/core/llm/reasoning';

export type RunErrorRecovery =
  | 'continue'
  | 'credentials'
  | 'credits'
  | 'model'
  | 'memory_model'
  | 'new_session'
  | 'vault';

export interface RunErrorDescription {
  title: string;
  message: string;
  recoveries: RunErrorRecovery[];
  model?: string;
  /** Where the vault gets enabled, taken from the platform's `vault_not_enabled` error message. */
  vaultUrl?: string;
}

export interface RunErrorIdentity {
  name: string;
  message: string;
}

const UNEXPECTED_ERROR = 'An unexpected error stopped the run. Copy the error details to investigate.';
const NO_REASON_AVAILABLE =
  'The provider rejected the request. A specific reason isn’t available here. Copy the error details and check the server logs.';

/** How `SessionRunEngine.abortForOmFailure` wraps an observer or reflector failure. */
const MEMORY_MODEL_FAILURE = /^Observational memory \w+ \w+ failed: /;

export function describeRunError(error: RunErrorIdentity): RunErrorDescription {
  const memoryFailure = MEMORY_MODEL_FAILURE.test(error.message);
  const description = { ...explainRunError(error, memoryFailure), model: providerModelId(error) };
  if (!memoryFailure) return description;
  // The memory model failed, not the session's: changing the session model can't fix it.
  return {
    ...description,
    recoveries: description.recoveries.map(recovery => (recovery === 'model' ? 'memory_model' : recovery)),
  };
}

function explainRunError(error: RunErrorIdentity, memoryFailure: boolean): Omit<RunErrorDescription, 'model'> {
  const vaultRefusal = vaultNotEnabledMessage(error);
  if (vaultRefusal !== undefined) {
    const vaultUrl = vaultRefusal.match(/https?:\/\/[^\s<>()"']+/)?.[0]?.replace(/[.,;:!?]+$/, '');
    return {
      title: 'Credential vault not enabled',
      message: `${vaultRefusal.replace(/\.?$/, '.')} Enable the vault, then send a message to continue the run.`,
      recoveries: ['vault', 'continue'],
      ...(vaultUrl ? { vaultUrl } : {}),
    };
  }
  if (error.name === PROVIDER_AUTH_REQUIRED_ERROR) {
    return { title: 'Provider sign-in required', message: error.message, recoveries: ['credentials', 'model'] };
  }
  const otherModel = memoryFailure ? 'another memory model in Memory settings' : 'another model';
  switch (classifyProviderError(error)) {
    case 'quota':
      if (isMastraGatewayCreditsError(error)) {
        return {
          title: 'Out of Mastra Gateway credits',
          message: `Your organization has no gateway credits left. Add credits, then continue the run, or choose ${otherModel}.`,
          recoveries: ['credits', 'continue', 'model'],
        };
      }
      return {
        title: 'Provider quota exhausted',
        message: afterProviderReason(
          error,
          memoryFailure
            ? 'Check the provider account’s billing or usage allowance, or use another credential or memory model in Memory settings.'
            : 'Check the provider account’s billing or usage allowance, or use another credential or model.',
        ),
        recoveries: ['credentials', 'model'],
      };
    case 'auth':
      return {
        title: 'Provider access failed',
        message: afterProviderReason(
          error,
          memoryFailure
            ? 'Review the credentials and the memory model chosen in Memory settings.'
            : 'Review the credentials and model access configured for this session.',
        ),
        recoveries: ['credentials', 'model'],
      };
    case 'context_overflow':
      return {
        title: memoryFailure
          ? 'Conversation exceeds the memory model’s limit'
          : 'Conversation exceeds the model’s limit',
        message: memoryFailure
          ? 'Choose a memory model with a larger context window in Memory settings, or start a new session.'
          : 'Choose a model with a larger context window or start a new session with a shorter prompt.',
        recoveries: ['model', 'new_session'],
      };
    case 'model_rejected':
      return {
        title: memoryFailure ? 'Memory model not available' : 'Model not available',
        message: afterProviderReason(
          error,
          memoryFailure ? 'Choose another memory model in Memory settings.' : 'Choose another model for this session.',
          'The provider rejected this model.',
        ),
        recoveries: ['model'],
      };
    case 'tool_history_rejected':
      return {
        title: 'Conversation history rejected',
        message:
          'The provider could not match a tool call with its result. Start a new session to keep working, and copy the error details so this session can be investigated.',
        recoveries: ['new_session'],
      };
    case 'invalid_request':
      return {
        title: 'Model request rejected',
        message: providerErrorReason(error) ?? NO_REASON_AVAILABLE,
        recoveries: ['model'],
      };
    case 'timeout':
      return {
        title: 'Request timed out',
        message: 'The request took too long to complete. Click Continue or send a message to try again.',
        recoveries: ['continue'],
      };
    case 'rate_limited':
      return {
        title: 'Provider rate limit reached',
        message: memoryFailure
          ? 'The provider account behind the memory model’s credential hit a rate or usage limit. Continue once it resets; if the provider says the request itself exceeds the allowance, reduce the context or start a new session. You can also use another credential or memory model in Memory settings.'
          : 'The provider account behind this session’s credential hit a rate or usage limit. Continue once it resets; if the provider says the request itself exceeds the allowance, reduce the context or start a new session. You can also use another credential or model.',
        recoveries: ['continue', 'credentials', 'model', 'new_session'],
      };
    case 'unavailable':
      return {
        title: 'Model provider temporarily unavailable',
        message: `The provider could not complete the request. Click Continue or send a message to try again, or choose ${otherModel}.`,
        recoveries: ['continue', 'model'],
      };
    case 'unknown':
      return describeUnclassifiedError(error);
  }
}

/**
 * The platform's message when sandbox create fails with `PlatformApiError` code `vault_not_enabled`.
 * Matched by shape rather than `instanceof`: the error comes from `@mastra/platform-workspace` and may be wrapped.
 */
function vaultNotEnabledMessage(error: unknown, depth = 0): string | undefined {
  if (depth > 4 || typeof error !== 'object' || error === null) return undefined;
  if ('name' in error && error.name === 'PlatformApiError' && 'code' in error && error.code === 'vault_not_enabled') {
    const proxyMessage = 'proxyMessage' in error ? error.proxyMessage : undefined;
    if (typeof proxyMessage === 'string' && proxyMessage) return proxyMessage;
    return 'message' in error && typeof error.message === 'string' ? error.message : '';
  }
  return vaultNotEnabledMessage('cause' in error ? error.cause : undefined, depth + 1);
}

const MASTRA_GATEWAY_HOST = /(?:^|\.)gateway(?:-api)?\.mastra\.ai$/;

/** The Mastra Gateway refused the run because its credits ran out. */
export function isMastraGatewayCreditsError(error: RunErrorIdentity): boolean {
  return classifyProviderError(error) === 'quota' && isMastraGatewayError(error) && !isGatewayLimitRefusal(error);
}

/** The gateway's 402s that adding credits doesn't lift: the organization's spend limit, and key or organization budgets. */
const GATEWAY_LIMIT_CODE = /\b(?:spend_limit_(?:reached|exceeded)|key_budget_\w+|organization_budget_\w+)\b/;

function isGatewayLimitRefusal(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== 'object' || error === null) return false;
  const field = (key: string): unknown => Reflect.get(error, key);
  const named = ['message', 'responseBody', 'type', 'code'].some(key => {
    const value = field(key);
    return typeof value === 'string' && GATEWAY_LIMIT_CODE.test(value);
  });
  return named || ['data', 'error', 'cause'].some(key => isGatewayLimitRefusal(field(key), depth + 1));
}

/**
 * The Mastra Gateway answered: a `mastra/…` model, a request sent to its host, or its billing reply
 * (which links to `gateway.mastra.ai`). The request reaches the gateway without the `mastra/` prefix.
 */
function isMastraGatewayError(error: RunErrorIdentity): boolean {
  return (
    providerModelId(error)?.startsWith(MASTRA_GATEWAY_PREFIX) === true ||
    calledMastraGateway(error) ||
    /gateway\.mastra\.ai/.test(providerErrorReason(error) ?? error.message)
  );
}

/** Whether the request, or a provider error it wraps, went to the gateway's host. */
function calledMastraGateway(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== 'object' || error === null) return false;
  const url = 'url' in error ? error.url : undefined;
  const cause = 'cause' in error ? error.cause : undefined;
  return (typeof url === 'string' && MASTRA_GATEWAY_HOST.test(hostOf(url))) || calledMastraGateway(cause, depth + 1);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function afterProviderReason(error: RunErrorIdentity, next: string, fallback?: string): string {
  const reason = providerErrorReason(error) ?? fallback;
  return reason ? `${reason.replace(/\.?$/, '.')} ${next}` : next;
}

function describeUnclassifiedError(error: RunErrorIdentity): Omit<RunErrorDescription, 'model'> {
  const message = providerErrorReason(error) ?? (error.message || UNEXPECTED_ERROR);
  const providerCall = PROVIDER_CALL_ERROR_NAME.test(error.name);
  return {
    title: providerCall ? 'Model request failed' : 'Run stopped',
    message,
    recoveries: providerCall ? ['model'] : [],
  };
}
