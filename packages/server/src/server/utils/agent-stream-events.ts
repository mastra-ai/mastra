import type {
  AgentChunkEventData,
  AgentErrorEventData,
  AgentFinishEventData,
  AgentStreamEvent,
} from '@mastra/core/agent/durable';
import { ChunkFrom } from '@mastra/core/stream';

type ObservedAgentFrame =
  | AgentChunkEventData
  | { type: 'error'; index?: number; payload: { error: AgentErrorEventData['error'] } }
  | {
      type: 'finish';
      runId: string;
      from: ChunkFrom;
      index?: number;
      payload: {
        output: unknown;
        stepResult: Pick<AgentFinishEventData['stepResult'], 'reason'> & {
          warnings?: unknown[];
          isContinued?: boolean;
        };
        messages?: AgentFinishEventData['messages'];
        stopCause?: AgentFinishEventData['stopCause'];
      };
    };

// Keep the HTTP wire shape aligned with core's createDurableAgentStream without
// subscribing again or rerunning output processors. Each frame carries its event's
// run-log index, which is what observe offsets count.
export function toAgentStreamChunks(event: AgentStreamEvent): ObservedAgentFrame[] {
  const { runId } = event;
  const logIndex = typeof event.index === 'number' ? { index: event.index } : undefined;
  // The abort frame is synthesized beside the finish frame of the same log entry, so only finish carries the index.
  const abort = { type: 'abort' as const, runId, from: ChunkFrom.AGENT, payload: {} };
  switch (event.type) {
    case 'chunk': {
      // The envelope index is authoritative: drop any index a forwarded sub-agent chunk carried.
      const { index: _nestedIndex, ...data } = event.data as AgentChunkEventData;
      return [{ ...data, ...logIndex } as AgentChunkEventData];
    }
    case 'step-start': {
      const chunk = event.data as AgentChunkEventData;
      if (!chunk || !('type' in chunk)) return [];
      const { index: _nestedIndex, ...data } = chunk;
      return [{ ...data, ...logIndex } as AgentChunkEventData];
    }
    case 'finish': {
      const data = event.data as AgentFinishEventData;
      let raw = data.output?.usage && 'raw' in data.output.usage ? data.output.usage.raw : undefined;
      // Public fullStream retains the latest defined step raw across its finish-usage reset.
      for (const step of [...(data.output?.steps ?? [])].reverse()) {
        const usage = step && typeof step === 'object' && 'usage' in step ? step.usage : undefined;
        if (usage && typeof usage === 'object' && 'raw' in usage && usage.raw !== undefined) {
          raw = usage.raw;
          break;
        }
      }
      const finish = {
        type: 'finish' as const,
        runId,
        from: ChunkFrom.AGENT,
        ...logIndex,
        payload: {
          output: raw === undefined ? data.output : { ...data.output, usage: { ...data.output.usage, raw } },
          stepResult: data.stepResult,
          ...(data.messages ? { messages: data.messages } : {}),
          ...(data.stopCause ? { stopCause: data.stopCause } : {}),
        },
      };
      if (data.stepResult?.reason !== 'abort') return [finish];
      const reason = data.stepResult.abortReason;
      return [reason === undefined ? abort : { ...abort, payload: { reason } }, finish];
    }
    case 'abort': {
      const data = event.data as { text?: string; steps: unknown[] };
      return [
        abort,
        {
          type: 'finish' as const,
          runId,
          from: ChunkFrom.AGENT,
          ...logIndex,
          payload: {
            output: {
              text: data.text,
              steps: data.steps,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            },
            stepResult: { reason: 'abort' as const, warnings: [], isContinued: false },
          },
        },
      ];
    }
    case 'error': {
      const data = event.data as AgentErrorEventData;
      return [{ type: 'error', ...logIndex, payload: { error: { ...data.error } } }];
    }
    default:
      return [];
  }
}
