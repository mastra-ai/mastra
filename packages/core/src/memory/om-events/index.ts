import type { AgentControllerEvent } from '../../agent-controller/types';

/** Agent Controller events derived from Observational Memory `data-om-*` stream parts. */
export type OmEvent = Extract<AgentControllerEvent, { type: `om_${string}` }>;

/** A stream part as it reaches a client: OM parts carry their fields under `data`. */
export interface OmStreamPart {
  type: string;
  data?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function getNestedRecord(record: Record<string, unknown> | undefined, key: string) {
  return record ? getRecord(record[key]) : undefined;
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function getOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function getOperationType(value: unknown): 'observation' | 'reflection' {
  return value === 'reflection' ? 'reflection' : 'observation';
}

function getActivationTrigger(value: unknown): 'ttl' | 'threshold' | 'provider_change' | undefined {
  if (value === 'ttl' || value === 'threshold' || value === 'provider_change') return value;
  return undefined;
}

function getOmStatus(value: unknown): 'idle' | 'running' | 'complete' {
  if (value === 'running' || value === 'complete') return value;
  return 'idle';
}

/**
 * Translates one `data-om-*` stream part into the event the Agent Controller emits for it, so any
 * client reading an agent stream derives OM progress the same way. Returns undefined for other parts
 * and for OM parts missing the fields their event needs.
 */
export function omEventFromChunk(chunk: OmStreamPart, fallbackThreadId?: string): OmEvent | undefined {
  if (!chunk.type.startsWith('data-om-')) return undefined;
  const payload = getRecord(chunk.data);
  if (!payload) return undefined;
  const cycleId = getString(payload.cycleId);

  switch (chunk.type) {
    case 'data-om-status': {
      const windows = getRecord(payload.windows);
      if (!windows) return undefined;
      const active = getNestedRecord(windows, 'active');
      const messages = getNestedRecord(active, 'messages');
      const observations = getNestedRecord(active, 'observations');
      const buffered = getNestedRecord(windows, 'buffered');
      const bufferedObservations = getNestedRecord(buffered, 'observations');
      const bufferedReflection = getNestedRecord(buffered, 'reflection');
      return {
        type: 'om_status',
        windows: {
          active: {
            messages: { tokens: getNumber(messages?.tokens, 0), threshold: getNumber(messages?.threshold, 0) },
            observations: {
              tokens: getNumber(observations?.tokens, 0),
              threshold: getNumber(observations?.threshold, 0),
            },
          },
          buffered: {
            observations: {
              status: getOmStatus(bufferedObservations?.status),
              chunks: getNumber(bufferedObservations?.chunks, 0),
              messageTokens: getNumber(bufferedObservations?.messageTokens, 0),
              projectedMessageRemoval: getNumber(bufferedObservations?.projectedMessageRemoval, 0),
              observationTokens: getNumber(bufferedObservations?.observationTokens, 0),
            },
            reflection: {
              status: getOmStatus(bufferedReflection?.status),
              inputObservationTokens: getNumber(bufferedReflection?.inputObservationTokens, 0),
              observationTokens: getNumber(bufferedReflection?.observationTokens, 0),
            },
          },
        },
        recordId: getString(payload.recordId) ?? '',
        threadId: getString(payload.threadId) ?? '',
        stepNumber: getNumber(payload.stepNumber, 0),
        generationCount: getNumber(payload.generationCount, 0),
      };
    }
    case 'data-om-observation-start': {
      if (!cycleId) return undefined;
      const operationType = getOperationType(payload.operationType);
      if (operationType === 'observation') {
        return {
          type: 'om_observation_start',
          cycleId,
          operationType,
          tokensToObserve: getNumber(payload.tokensToObserve, 0),
        };
      }
      return { type: 'om_reflection_start', cycleId, tokensToReflect: getNumber(payload.tokensToObserve, 0) };
    }
    case 'data-om-observation-end': {
      if (!cycleId) return undefined;
      if (payload.operationType === 'reflection') {
        return {
          type: 'om_reflection_end',
          cycleId,
          durationMs: getNumber(payload.durationMs, 0),
          compressedTokens: getNumber(payload.observationTokens, 0),
          observations: getString(payload.observations),
        };
      }
      return {
        type: 'om_observation_end',
        cycleId,
        durationMs: getNumber(payload.durationMs, 0),
        tokensObserved: getNumber(payload.tokensObserved, 0),
        observationTokens: getNumber(payload.observationTokens, 0),
        observations: getString(payload.observations),
        currentTask: getString(payload.currentTask),
        suggestedResponse: getString(payload.suggestedResponse),
      };
    }
    case 'data-om-observation-failed': {
      const failure = {
        cycleId: cycleId ?? 'unknown',
        error: getString(payload.error) ?? 'Unknown error',
        durationMs: getNumber(payload.durationMs, 0),
      };
      return getOperationType(payload.operationType) === 'reflection'
        ? { type: 'om_reflection_failed', ...failure }
        : { type: 'om_observation_failed', ...failure };
    }
    case 'data-om-buffering-start':
      if (!cycleId) return undefined;
      return {
        type: 'om_buffering_start',
        cycleId,
        operationType: getOperationType(payload.operationType),
        tokensToBuffer: getNumber(payload.tokensToBuffer, 0),
      };
    case 'data-om-buffering-end':
      if (!cycleId) return undefined;
      return {
        type: 'om_buffering_end',
        cycleId,
        operationType: getOperationType(payload.operationType),
        tokensBuffered: getNumber(payload.tokensBuffered, 0),
        bufferedTokens: getNumber(payload.bufferedTokens, 0),
        observations: getString(payload.observations),
      };
    case 'data-om-buffering-failed':
      return {
        type: 'om_buffering_failed',
        cycleId: cycleId ?? 'unknown',
        operationType: getOperationType(payload.operationType),
        error: getString(payload.error) ?? 'Unknown error',
      };
    case 'data-om-activation':
      if (!cycleId) return undefined;
      return {
        type: 'om_activation',
        cycleId,
        operationType: getOperationType(payload.operationType),
        chunksActivated: getNumber(payload.chunksActivated, 0),
        tokensActivated: getNumber(payload.tokensActivated, 0),
        observationTokens: getNumber(payload.observationTokens, 0),
        messagesActivated: getNumber(payload.messagesActivated, 0),
        generationCount: getNumber(payload.generationCount, 0),
        triggeredBy: getActivationTrigger(payload.triggeredBy),
        lastActivityAt: getOptionalNumber(payload.lastActivityAt),
        ttlExpiredMs: getOptionalNumber(payload.ttlExpiredMs),
        activateAfterIdle: getOptionalNumber(getRecord(payload.config)?.activateAfterIdle),
        previousModel: getString(payload.previousModel),
        currentModel: getString(payload.currentModel),
      };
    case 'data-om-thread-update': {
      const newTitle = getString(payload.newTitle);
      if (!newTitle) return undefined;
      return {
        type: 'om_thread_title_updated',
        cycleId: cycleId ?? 'unknown',
        threadId: getString(payload.threadId) ?? fallbackThreadId ?? 'unknown',
        oldTitle: getString(payload.oldTitle),
        newTitle,
      };
    }
    default:
      return undefined;
  }
}

/**
 * Token formatter: `8200 → "8.2k"`, `12000 → "12k"`. Matches
 * `mastracode/tui/src/tui/components/om-marker.ts` so OM lines render the same
 * way across surfaces.
 */
export function formatTokens(tokens: number): string {
  if (tokens === 0) return '0';
  const k = tokens / 1000;
  return k % 1 === 0 ? `${k}k` : `${k.toFixed(1)}k`;
}
