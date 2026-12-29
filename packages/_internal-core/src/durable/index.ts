export interface DurableStepFinishState {
  accumulatedSteps: unknown[];
  deferredStepFinishChunk?: unknown;
  lastStepResult?: {
    reason?: string;
  };
}

interface DurableToolResultRecord {
  toolCallId?: string;
  result?: unknown;
  error?: unknown;
}

// AI SDK's model output for a tool that returned `result` without error.
function toolModelOutput(result: unknown) {
  return typeof result === 'string' ? { type: 'text', value: result } : { type: 'json', value: result ?? null };
}

function sameJson(a: unknown, b: unknown): boolean {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Drops a tool-result part's `output` from step content when it can be rebuilt
 * from the step's `toolResults`. Step records are copied into every durable
 * snapshot, so storing each tool result twice per record multiplies snapshot
 * size (#20747). `expandDurableStepContent` restores the dropped outputs.
 */
export function compactDurableStepContent(content: unknown[], toolResults: DurableToolResultRecord[] = []): unknown[] {
  return content.map(part => {
    const p = part as { type?: string; toolCallId?: string; output?: unknown };
    if (p?.type !== 'tool-result') return part;
    const toolResult = toolResults.find(r => r.toolCallId === p.toolCallId);
    if (!toolResult || toolResult.error !== undefined) return part;
    if (!sameJson(p.output, toolModelOutput(toolResult.result))) return part;
    const { output: _output, ...rest } = p;
    return rest;
  });
}

/** Restores the tool-result outputs `compactDurableStepContent` dropped. */
export function expandDurableStepContent(content: unknown[], toolResults: DurableToolResultRecord[] = []): unknown[] {
  return content.map(part => {
    const p = part as { type?: string; toolCallId?: string; output?: unknown };
    if (p?.type !== 'tool-result' || 'output' in p) return part;
    const toolResult = toolResults.find(r => r.toolCallId === p.toolCallId);
    return toolResult ? { ...p, output: toolModelOutput(toolResult.result) } : part;
  });
}

/**
 * A step record without the reasoning, sources and emitted tool arguments it keeps for report callbacks fired by
 * another process. Other readers get the step as they did before the record held them.
 */
export function withoutReportParts<T>(step: T): T {
  if (!step || typeof step !== 'object' || !('reasoning' in step || 'sources' in step || 'emittedToolArgs' in step)) {
    return step;
  }
  const {
    reasoning: _reasoning,
    sources: _sources,
    emittedToolArgs: _emittedToolArgs,
    ...rest
  } = step as T & { reasoning?: unknown; sources?: unknown; emittedToolArgs?: unknown };
  return rest as T;
}

// Fields a step's tool-result records keep only for the run hooks.
const RUN_HOOK_FIELDS = ['emittedResult', 'hiddenFromRunHooks'];

function hasRunHookFields(record: unknown): boolean {
  return !!record && typeof record === 'object' && RUN_HOOK_FIELDS.some(key => key in record);
}

/**
 * A step record without the tool-result fields it keeps for the run hooks. Other readers get the step as they did
 * before the record held them.
 */
export function withoutRunHookParts<T>(step: T): T {
  const toolResults = (step as { toolResults?: unknown } | null)?.toolResults;
  if (!Array.isArray(toolResults) || !toolResults.some(hasRunHookFields)) return step;
  return {
    ...step,
    toolResults: toolResults.map(record => {
      if (!hasRunHookFields(record)) return record;
      const rest = { ...(record as Record<string, unknown>) };
      for (const key of RUN_HOOK_FIELDS) delete rest[key];
      return rest;
    }),
  };
}

/** Step records with their full content, for callers that hand them to user code. */
export function expandDurableSteps<T>(steps: T[]): T[] {
  return steps.map(record => {
    const step = withoutRunHookParts(withoutReportParts(record));
    const s = step as { content?: unknown; toolResults?: DurableToolResultRecord[] };
    return Array.isArray(s?.content) ? { ...step, content: expandDurableStepContent(s.content, s.toolResults) } : step;
  });
}

export type DurableToolResultPart = { type: 'tool-result'; toolCallId?: string; toolName?: string; dynamic?: boolean };

/** A step as `stopWhen` sees it: tool results are the AI SDK parts from its content. */
export type DurableStopConditionStep<T> = Omit<T, 'toolResults'> & {
  toolResults: DurableToolResultPart[];
  staticToolResults: DurableToolResultPart[];
  dynamicToolResults: DurableToolResultPart[];
};

function isToolResultPart(part: unknown): part is DurableToolResultPart {
  return (part as { type?: unknown } | null)?.type === 'tool-result';
}

/**
 * Step records for a user's `stopWhen`. It is an AI SDK stop condition, so each
 * step's tool results must be the AI SDK tool-result parts from its content, as
 * the default loop builds them (#28519). The records themselves keep tool-call
 * payloads in `toolResults`, which compaction reads. Records written before
 * steps carried content are returned as stored.
 */
export function durableStopConditionSteps<T>(steps: T[]): Array<DurableStopConditionStep<T> | T> {
  return expandDurableSteps(steps).map(step => {
    const content = (step as { content?: unknown } | null)?.content;
    if (!Array.isArray(content)) return step;
    const toolResults = content.filter(isToolResultPart);
    return {
      ...step,
      toolResults,
      staticToolResults: toolResults.filter(part => part.dynamic === false),
      dynamicToolResults: toolResults.filter(part => part.dynamic === true),
    };
  });
}

export function buildDurableStepContent(state: DurableStepFinishState): unknown[] {
  const step = state.accumulatedSteps.at(-1) as any;
  if (!step) return [];
  // Steps recorded since content was added to the step record carry the same
  // content stopWhen sees; rebuild only for snapshots written before that.
  if (Array.isArray(step.content)) return expandDurableStepContent(step.content, step.toolResults);

  const content: unknown[] = [];
  if (step.text) {
    content.push({ type: 'text', text: step.text });
  }
  for (const toolCall of step.toolCalls ?? []) {
    content.push({
      type: 'tool-call',
      toolCallId: toolCall.toolCallId,
      toolName: toolCall.toolName,
      args: toolCall.args,
    });
  }
  for (const toolResult of step.toolResults ?? []) {
    const isDeniedApproval = toolResult.approval?.approved === false;
    const isPendingClientCall =
      toolResult.result === undefined &&
      !toolResult.error &&
      !toolResult.aborted &&
      !toolResult.resultBlocked &&
      !toolResult.providerExecuted &&
      !isDeniedApproval;
    if (isPendingClientCall) continue;

    content.push({
      type: 'tool-result',
      toolCallId: toolResult.toolCallId,
      toolName: toolResult.toolName,
      result: toolResult.error ? toolResult.error.message : toolResult.result,
      ...(toolResult.error ? { isError: true } : {}),
    });
  }
  return content;
}

export function buildDeferredStepFinishChunk(state: DurableStepFinishState, isContinued: boolean): any | undefined {
  const deferredChunk = state.deferredStepFinishChunk as any;
  if (!deferredChunk) return undefined;

  return {
    ...deferredChunk,
    payload: {
      ...deferredChunk.payload,
      stepResult: {
        ...deferredChunk.payload?.stepResult,
        ...(state.lastStepResult?.reason ? { reason: state.lastStepResult.reason } : {}),
        isContinued,
      },
      _durableStepContent: buildDurableStepContent(state),
    },
  };
}
