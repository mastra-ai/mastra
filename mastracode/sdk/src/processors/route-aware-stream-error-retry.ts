import { classifyProviderError } from '@mastra/core/error';
import { StreamErrorRetryProcessor } from '@mastra/core/processors';
import type {
  ProcessAPIErrorArgs,
  ProcessAPIErrorResult,
  StreamErrorRetryProcessorOptions,
} from '@mastra/core/processors';

import { resolveCredentialStore } from '../agents/credential-resolver.js';
import { requestRouteHasNextModel } from '../agents/model.js';
import { requestHasUntriedAccount } from '../auth/account-rotation-processor.js';
import type { RoutingControllerContext } from '../auth/account-rotation-processor.js';
import type { CredentialStore } from '../auth/types.js';

/**
 * Leaves a rate limit to account rotation whenever the request can move on:
 * to another subscription of the provider, or to the route's next model.
 * Only with nowhere left to go does it wait out `Retry-After` and retry.
 */
export class RouteAwareStreamErrorRetryProcessor extends StreamErrorRetryProcessor {
  readonly #credentialStore: CredentialStore | undefined;

  /** Without a `credentialStore` there is no subscription to move to: only the route is asked. */
  constructor(options: StreamErrorRetryProcessorOptions & { credentialStore?: CredentialStore } = {}) {
    super(options);
    this.#credentialStore = options.credentialStore;
  }

  override async processAPIError(args: ProcessAPIErrorArgs): Promise<ProcessAPIErrorResult | void> {
    const rateLimited = classifyProviderError(args.error) === 'rate_limited';
    if (rateLimited) {
      const store = resolveCredentialStore(args.requestContext) ?? this.#credentialStore;
      if ((store && requestHasUntriedAccount(args, store)) || routeCanHop(args)) return;
    }

    // Core's retry count also holds rotation's switches, which would leave the
    // last subscription no wait at all. A rate limit is judged on the retries
    // this processor made itself; like core's count, they belong to one model step.
    const { state, stepNumber } = args;
    const own = state.retryStep === stepNumber && typeof state.retries === 'number' ? state.retries : 0;
    const result = await super.processAPIError(rateLimited ? { ...args, retryCount: own } : args);
    if (result?.retry) Object.assign(state, { retryStep: stepNumber, retries: own + 1 });
    return result;
  }
}

function routeCanHop({ requestContext }: ProcessAPIErrorArgs): boolean {
  const controller = requestContext?.get('controller') as RoutingControllerContext | undefined;
  return requestRouteHasNextModel(requestContext, controller);
}
