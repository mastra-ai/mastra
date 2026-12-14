import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import type { ChannelAdapterBaseConfig } from '@mastra/core/channels';
import { parseMemoryRequestContext } from '@mastra/core/memory';
import type { OutputProcessor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';

import { describeRunError } from '../run-error.js';
import type { FactoryChannelsConfig } from './base.js';

/**
 * Thread setting naming the last run error posted in the thread's channel. While a
 * run fails the same way, its error is posted once: a session woken again and again
 * by reports retries every time, and would post the same error every time.
 */
export const POSTED_RUN_ERROR_SETTING = 'factoryPostedRunError';

function postedRunErrorKey(error: Error): string {
  const { title, model, message } = describeRunError(error);
  return [title, model ?? '', message].join('\n');
}

/**
 * The run's own copy of its thread's metadata, loaded when the run started: reading it reads
 * nothing from storage. The run keeps it current with its own writes, so a later post in the
 * same run sees what an earlier one recorded, or that a successful step cleared it.
 */
function threadMetadata(requestContext: RequestContext | undefined): Record<string, unknown> | undefined {
  return parseMemoryRequestContext(requestContext)?.thread?.metadata;
}

function postedRunError(requestContext: RequestContext | undefined): unknown {
  return threadMetadata(requestContext)?.[POSTED_RUN_ERROR_SETTING];
}

function recordPostedRunError(requestContext: RequestContext | undefined, key: string | undefined): void {
  const metadata = threadMetadata(requestContext);
  if (metadata) {
    if (key === undefined) delete metadata[POSTED_RUN_ERROR_SETTING];
    else metadata[POSTED_RUN_ERROR_SETTING] = key;
  }
  void controllerOf(requestContext)
    ?.setThreadSetting?.({ key: POSTED_RUN_ERROR_SETTING, value: key })
    .catch(() => {});
}

function controllerOf(requestContext: RequestContext | undefined) {
  return requestContext?.get('controller') as AgentControllerRequestContext | undefined;
}

type FormatError = NonNullable<ChannelAdapterBaseConfig['formatError']>;

/** Wraps a channel's error rendering so an error the thread already shows posts nothing. */
export function postRunErrorOnce(formatError?: FormatError): FormatError {
  return (error, context) => {
    const key = postedRunErrorKey(error);
    if (postedRunError(context.requestContext) === key) return null;
    recordPostedRunError(context.requestContext, key);
    // Without a formatter of its own, the adapter keeps core's default text (`undefined`).
    return formatError?.(error, context);
  };
}

/** Every adapter of a channels config, posting each run error once per thread. */
export function withRunErrorsPostedOnce(config: FactoryChannelsConfig): FactoryChannelsConfig {
  return {
    ...config,
    adapters: Object.fromEntries(
      Object.entries(config.adapters).map(([platform, entry]) => [
        platform,
        { ...entry, formatError: postRunErrorOnce(entry.formatError) },
      ]),
    ),
  };
}

/**
 * Forgets the posted error once a run gets an answer from its model, so the
 * next failure, even the same one, is posted again. Writes only on runs that
 * started with an error recorded.
 */
export const postedRunErrorReset: OutputProcessor = {
  id: 'factory-posted-run-error-reset',
  processOutputStream: async ({ part, state, requestContext }) => {
    if (part.type !== 'step-finish' || part.payload.stepResult.reason === 'error' || state.postedRunErrorReset) {
      return part;
    }
    state.postedRunErrorReset = true;
    if (postedRunError(requestContext) !== undefined) recordPostedRunError(requestContext, undefined);
    return part;
  },
};
