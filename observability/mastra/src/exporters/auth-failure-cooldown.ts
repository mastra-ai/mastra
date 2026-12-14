import type { IMastraLogger } from '@mastra/core/logger';
import { fetchWithRetry } from '@mastra/core/utils';

const AUTH_FAILURE_STATUSES = new Set([401, 403]);
const AUTH_COOLDOWN_BASE_MS = 60_000;
// Target cap before jitter; positive jitter can exceed this to avoid synchronized retry probes.
const AUTH_COOLDOWN_MAX_MS = 15 * 60_000;
const AUTH_COOLDOWN_JITTER_RATIO = 0.1;

export class AuthFailureError extends Error {
  readonly status: number;

  constructor(status: number, cause?: unknown) {
    super(`Request failed with authentication status: ${status}`, { cause });
    this.name = 'AuthFailureError';
    this.status = status;
  }
}

export function isAuthFailureError(error: unknown): error is AuthFailureError {
  return error instanceof AuthFailureError;
}

function isAuthFailureStatus(status: number): boolean {
  return AUTH_FAILURE_STATUSES.has(status);
}

/**
 * `options` may be a function so each attempt (including retries) gets fresh
 * request options, e.g. a newly resolved session token.
 */
export async function fetchWithAuthFailureHandling(
  url: string,
  options: RequestInit | (() => Promise<RequestInit>),
  maxRetries: number,
  callerShouldRetry?: (response: Response) => boolean,
): Promise<Response> {
  if (typeof options !== 'function') return attempt(url, options, maxRetries, callerShouldRetry);
  for (let retryCount = 1; ; retryCount++) {
    const init = await options();
    let stop = false;
    try {
      return await attempt(url, init, 1, response => ((stop = !(callerShouldRetry?.(response) ?? true)), !stop));
    } catch (error) {
      if (stop || isAuthFailureError(error) || init.signal?.aborted || retryCount >= maxRetries) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(1000 * Math.pow(2, retryCount), 10000)));
  }
}

async function attempt(
  url: string,
  options: RequestInit,
  maxRetries: number,
  callerShouldRetry?: (response: Response) => boolean,
): Promise<Response> {
  let authFailureStatus: number | undefined;

  try {
    return await fetchWithRetry(url, options, maxRetries, {
      shouldRetryResponse: response => {
        if (isAuthFailureStatus(response.status)) {
          authFailureStatus = response.status;
          return false;
        }

        return callerShouldRetry?.(response) ?? true;
      },
    });
  } catch (error) {
    if (authFailureStatus !== undefined) {
      throw new AuthFailureError(authFailureStatus, error);
    }

    throw error;
  }
}

export class AuthFailureCooldown {
  private failureCount = 0;
  private cooldownUntilMs = 0;
  private droppedEventsDuringCooldown = 0;

  constructor(
    private readonly exporterName: string,
    private readonly getLogger: () => IMastraLogger,
  ) {}

  private shouldDropEvents(): boolean {
    return Date.now() < this.cooldownUntilMs;
  }

  dropEventIfCoolingDown(): boolean {
    return this.dropEventsIfCoolingDown(1);
  }

  dropEventsIfCoolingDown(count: number): boolean {
    if (!this.shouldDropEvents()) {
      return false;
    }

    this.droppedEventsDuringCooldown += count;
    return true;
  }

  reset(): number {
    const droppedEventsDuringCooldown = this.droppedEventsDuringCooldown;

    this.failureCount = 0;
    this.cooldownUntilMs = 0;
    this.droppedEventsDuringCooldown = 0;

    return droppedEventsDuringCooldown;
  }

  recordFailure(args: { status: number; failedSignals: string[]; droppedBatchSize: number }): void {
    this.failureCount++;
    const droppedEventsDuringCooldown = this.droppedEventsDuringCooldown;
    this.droppedEventsDuringCooldown = 0;

    const targetCooldownMs = Math.min(AUTH_COOLDOWN_BASE_MS * Math.pow(2, this.failureCount - 1), AUTH_COOLDOWN_MAX_MS);
    const jitterMs = Math.floor(targetCooldownMs * AUTH_COOLDOWN_JITTER_RATIO * (Math.random() - 0.5) * 2);
    const cooldownMs = Math.max(AUTH_COOLDOWN_BASE_MS, targetCooldownMs + jitterMs);
    const cooldownSeconds = Math.ceil(cooldownMs / 1000);

    this.cooldownUntilMs = Date.now() + cooldownMs;

    this.getLogger().warn(
      `${this.exporterName} received an authentication failure; pausing uploads for ${cooldownSeconds}s`,
      {
        status: args.status,
        failedSignals: args.failedSignals,
        droppedBatchSize: args.droppedBatchSize,
        droppedEventsDuringCooldown,
        authFailureCount: this.failureCount,
        cooldownMs,
      },
    );
  }
}
