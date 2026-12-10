import { createTool, isProviderDefinedTool } from '@mastra/core/tools';
import type { Tool } from '@mastra/core/tools';
// psychoscript is pinned to an exact version: a checkpoint only resumes on the build that wrote it.
import type { Runtime } from 'psychoscript';
import { z } from 'zod/v4';
import type { CatalogEntry } from './catalog';
import { CheckpointError, checkpointKey, createCheckpointStore, resolveCache } from './checkpoint';
import type { CheckpointPhase, CheckpointStore, LoadedCheckpoint } from './checkpoint';
import { capValue, safeStringify } from './limits';
import { assertSupportedNode } from './node-version';
import { createProgramRunner } from './runner';
import type { ProgramRunner, SuspendOutcome } from './runner';
import { Session } from './session';
import type { OuterContext, PendingSuspension } from './session';
import { resolveSettings } from './settings';
import type { Settings } from './settings';
import type { CodeModeSuspendPayload, PsychoscriptCodeModeResult, PsychoscriptToolOptions } from './types';

const inputSchema = z.object({
  code: z.string().describe('The JavaScript program body. Send the code itself, not a markdown code block.'),
});

const callErrorSchema = z.object({ message: z.string(), name: z.string().optional() });

const outputSchema = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  logs: z.array(z.string()).optional(),
  error: z.object({ message: z.string(), name: z.string().optional(), line: z.number().optional() }).optional(),
  toolCalls: z
    .array(
      z.object({
        key: z.string(),
        tool: z.string(),
        status: z.enum(['success', 'error', 'suspended']),
        input: z.unknown().optional(),
        output: z.unknown().optional(),
        error: callErrorSchema.optional(),
        durationMs: z.number().optional(),
      }),
    )
    .optional(),
  toolCallsOmitted: z.number().optional(),
});

/** True for anything a program can call: it runs on the host (not provider-executed) and has `execute`. */
export function isCallableTool(tool: unknown): boolean {
  if (typeof tool !== 'object' || tool === null) return false;
  if (isProviderDefinedTool(tool)) return false;
  return typeof (tool as { execute?: unknown }).execute === 'function';
}

function catalogFrom(tools: Record<string, unknown>, ownId: string): CatalogEntry[] {
  return Object.entries(tools)
    .filter(([name, tool]) => name !== ownId && isCallableTool(tool))
    .map(([name, tool]) => ({ name, tool, description: (tool as { description?: string }).description ?? '' }));
}

/** @internal The tools a program can call from a step's tool record. */
export function callableToolNames(tools: Record<string, unknown>, ownId: string): string[] {
  return catalogFrom(tools, ownId).map(entry => entry.name);
}

/** The model sees the result without the nested-call record, which is for clients and history. */
export function toModelOutput(output: PsychoscriptCodeModeResult) {
  if (typeof output !== 'object' || output === null) return { type: 'json' as const, value: output ?? null };
  const { toolCalls: _toolCalls, toolCallsOmitted: _omitted, ...value } = output;
  return { type: 'json' as const, value: JSON.parse(safeStringify(value) ?? 'null') };
}

/** The nested calls, and the logs psychoscript returned with a finished run (an aborted one has none). */
function report(session: Session, options?: { modelFacing?: boolean; logs?: readonly string[] }) {
  const logs = options?.logs ?? [];
  const { toolCalls, omitted } = session.toolCalls(options);
  return {
    ...(logs.length > 0 ? { logs: [...logs] } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(omitted > 0 ? { toolCallsOmitted: omitted } : {}),
  };
}

/**
 * A nested tool's resume schema as a JSON Schema object. Core passes it to `suspend()` as a JSON
 * string, which is also the form forwarded in the outer suspend options.
 */
function resumeSchemaObject(schema: unknown): Record<string, unknown> | undefined {
  if (typeof schema === 'string') {
    try {
      const parsed = JSON.parse(schema);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return schema && typeof schema === 'object' && !Array.isArray(schema)
    ? (schema as Record<string, unknown>)
    : undefined;
}

/**
 * Before suspending for an approval or a nested `suspend()`, how long the program's other running
 * calls may take to finish. Calls still running then are stopped and run again on resume.
 */
const SETTLE_TIMEOUT_MS = 30_000;

/** Tool invocation states of a call that has ended (an approval in progress has not). */
const FINISHED_STATES = new Set(['result', 'output-error', 'output-denied']);

/**
 * What the conversation says about this call. Tool call ids can repeat across loop iterations, so
 * only the latest invocation of the id is this call; earlier ones say nothing about it.
 */
interface CallEvidence {
  /** How many invocations of this id with this program the conversation holds. */
  count: number;
  /** The latest invocation of this id, when there is one. */
  latest?: {
    /** E.g. `call` while it runs or waits for approval. */
    state: string;
    /** Whether it was called with this program (its input is readable and matches). */
    sameProgram: boolean;
    /**
     * Core still records an open approval request for it. Core removes the request before it
     * reruns an approved call, so a rerun that still finds it is not an approval (a crash after the
     * request was stored, before the run was suspended).
     */
    approvalPending: boolean;
  };
}

/**
 * The conversation as the agent loop sees it, or else as memory stored it: a DurableAgent step that
 * runs in another process than the one that started the run has no live messages. `undefined` when
 * neither can be read (no memory thread).
 */
async function readMessages(ctx: OuterContext): Promise<readonly unknown[] | undefined> {
  const getMessages = ctx.agent?.getMessages;
  if (typeof getMessages === 'function') {
    try {
      return getMessages();
    } catch {
      // Fall through to storage.
    }
  }
  const threadId = ctx.agent?.threadId;
  if (!threadId) return undefined;
  try {
    const storage = (ctx.mastra as { getStorage?: () => unknown } | undefined)?.getStorage?.() as
      | { getStore?: (name: string) => Promise<unknown> }
      | undefined;
    const memory = (await storage?.getStore?.('memory')) as
      | { listMessages?: (args: { threadId: string; perPage: false }) => Promise<{ messages: unknown[] }> }
      | undefined;
    if (!memory?.listMessages) return undefined;
    return (await memory.listMessages({ threadId, perPage: false })).messages;
  } catch {
    return undefined;
  }
}

/** `undefined` when the conversation can't be read. */
async function callEvidence(ctx: OuterContext, toolCallId: string, code: string): Promise<CallEvidence | undefined> {
  const messages = await readMessages(ctx);
  if (!messages) return undefined;
  const evidence: CallEvidence = { count: 0 };
  for (const message of messages) {
    const content = (message as { content?: { parts?: unknown[]; metadata?: unknown } })?.content;
    for (const part of content?.parts ?? []) {
      const invocation = (
        part as { type?: string; toolInvocation?: { toolCallId?: string; state?: string; args?: unknown } }
      ).toolInvocation;
      if ((part as { type?: string }).type !== 'tool-invocation' || invocation?.toolCallId !== toolCallId) continue;
      const sameProgram = (invocation.args as { code?: unknown } | undefined)?.code === code;
      if (sameProgram) evidence.count += 1;
      // Core keeps the approval request on the message that carries the call.
      const pending = (content?.metadata as { pendingToolApprovals?: Record<string, unknown> } | undefined)
        ?.pendingToolApprovals;
      evidence.latest = {
        state: invocation.state ?? '',
        sameProgram,
        approvalPending: !!(pending && typeof pending === 'object' && pending[toolCallId]),
      };
    }
  }
  return evidence;
}

/**
 * Opens this call's checkpoint, or throws when the checkpoint is bad. A call without a tool call id
 * (run directly, not by an agent) gets no store: nothing could ever find its checkpoints again.
 */
async function openCheckpoint(settings: Settings, ctx: OuterContext, code: string) {
  const toolCallId = ctx.agent?.toolCallId;
  if (!toolCallId) return { store: undefined, checkpoint: undefined, approvalGranted: false };
  const evidence = await callEvidence(ctx, toolCallId, code);
  // The latest invocation with this program is this call, when the conversation holds it.
  const current = evidence?.latest?.sameProgram ? evidence : undefined;
  // The agent runs a tool as soon as the model streams its call, before the step's message joins the
  // conversation, so a first run usually finds no open invocation of this call yet. It is then the
  // next one, and the checkpoint must say so: an approved rerun finds the call in the conversation and
  // compares counts.
  const holdsThisCall = current !== undefined && !FINISHED_STATES.has(current.latest!.state);
  const store = createCheckpointStore({
    cache: resolveCache(settings.checkpoints.cache, ctx.mastra),
    key: checkpointKey({ resourceId: ctx.agent?.resourceId, runId: ctx.runId, toolCallId, code }),
    ttls: { runningTtlMs: settings.checkpoints.runningTtlMs, suspendedTtlMs: settings.checkpoints.suspendedTtlMs },
    invocation: evidence && (holdsThisCall ? evidence.count : evidence.count + 1),
  });

  if (current && FINISHED_STATES.has(current.latest!.state)) {
    // The conversation's latest call under this id and program has ended, so this execution isn't
    // in it yet and anything under the key was left by that call; never resume, or approve, from it.
    await store.delete();
    return { store, checkpoint: undefined, approvalGranted: false };
  }
  // Without a checkpoint (never written, or expired) the program starts over, and a nested call
  // that needs approval asks again.
  let checkpoint = await store.load();
  if (checkpoint?.invocation !== undefined && evidence && evidence.count > checkpoint.invocation) {
    // Written by an earlier invocation under the same id and program, e.g. one that was declined
    // and that the model then called again. Never resume, or approve, from it. (A conversation
    // holding fewer is one that doesn't have this call yet, as on restart recovery.)
    await store.delete();
    checkpoint = undefined;
  }
  // Core does not tell a tool that its call was approved: a bare `{ approved: true }` is dropped
  // before `execute` reruns, and the approval request is removed from the conversation. Core only
  // reruns a call parked for approval once the request is answered, and a decline never reruns it.
  // So a rerun that finds a `suspended` approval checkpoint counts as approved only on positive
  // evidence: the conversation holds the very invocation that parked (same id, program and count),
  // still open, with no approval request left. Anything less (a `pending-approval` checkpoint, an
  // open request, a conversation that can't be read or doesn't hold the call) asks again.
  const approvalGranted =
    checkpoint?.phase === 'suspended' &&
    current !== undefined &&
    checkpoint.invocation === current.count &&
    current.latest!.approvalPending === false;
  return { store, checkpoint, approvalGranted };
}

/** The limits psychoscript enforces itself, without the ones left unset. */
function psychoscriptLimits({ limits }: Settings): Runtime.Limits {
  const { timeoutMs, maxOutputBytes, maxValueDepth } = limits;
  return {
    maxOutputBytes,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxValueDepth !== undefined ? { maxValueDepth } : {}),
  };
}

/** Runs one program, from its start or from a checkpoint, until it ends, suspends or is aborted. */
async function runProgram({
  code,
  ctx,
  settings,
  entries,
}: {
  code: string;
  ctx: OuterContext;
  settings: Settings;
  entries: CatalogEntry[];
}): Promise<PsychoscriptCodeModeResult | undefined> {
  let store: CheckpointStore | undefined;
  let checkpoint: LoadedCheckpoint | undefined;
  let approvalGranted = false;
  ({ store, checkpoint, approvalGranted } = await openCheckpoint(settings, ctx, code));

  const resumeData = ctx.agent?.resumeData;
  if (resumeData != null && !checkpoint) {
    // `autoResumeSuspendedTools` has the model call the tool again under a new id, so no checkpoint
    // matches and the program would silently start over. Resume data that looks like an approval
    // decision is no exception: core drops a real `{ approved: true }` before `execute` reruns, so
    // whatever arrives here is some tool's own answer.
    throw new CheckpointError(
      '`execute` was resumed with resume data, but there is no checkpoint for this tool call. ' +
        'A suspended program resumes only under its own tool call id (`agent.resumeStream(resumeData, { runId, toolCallId })`); ' +
        '`autoResumeSuspendedTools` calls the tool again under a new id and is not supported. ' +
        'The checkpoint may also have expired (`checkpoints.suspendedTtlMs`).',
    );
  }

  const nestedAbort = new AbortController();
  const runStop = new AbortController();
  const session = new Session({
    entries,
    settings,
    ctx,
    abortSignal: nestedAbort.signal,
    canSuspend: !!store && typeof ctx.agent?.suspend === 'function',
    onLimit: () => runStop.abort(),
    resumeData,
    approvalGranted,
  });
  const runner = createProgramRunner(
    settings,
    {
      start: checkpoint
        ? { bytes: checkpoint.bytes }
        : { code: stripCodeFence(code), runId: ctx.agent?.toolCallId ?? crypto.randomUUID() },
      limits: psychoscriptLimits(settings),
      catalog: entries,
      signal: runStop.signal,
    },
    session,
  );
  try {
    return await driveProgram({ ctx, settings, store, session, runner, runStop, nestedAbort });
  } finally {
    runner.dispose();
  }
}

/** Runs the program to its end, its suspension or the caller's abort, checkpointing as it goes. */
async function driveProgram({
  ctx,
  settings,
  store,
  session,
  runner,
  runStop,
  nestedAbort,
}: {
  ctx: OuterContext;
  settings: Settings;
  store: CheckpointStore | undefined;
  session: Session;
  runner: ProgramRunner;
  runStop: AbortController;
  nestedAbort: AbortController;
}): Promise<PsychoscriptCodeModeResult | undefined> {
  const logger = ctx.mastra?.getLogger?.();
  const outerSignal = ctx.abortSignal;
  let running = runner.run();

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>(resolve => {
    onAbort = () => resolve();
    if (outerSignal?.aborted) resolve();
    else outerSignal?.addEventListener('abort', onAbort, { once: true });
  });
  let lastCheckpointAt = Date.now();
  // After a failed checkpoint, the next attempt waits a full interval instead of retrying at once.
  let retryAfter = 0;

  /**
   * Snapshots the program. psychoscript can only snapshot by stopping the run, so a periodic
   * checkpoint resumes it in place right after; nested calls in flight keep running meanwhile.
   * Calls that finish while it is taken stay pending and get one follow-up checkpoint together.
   */
  const takeCheckpoint = async (
    phase: CheckpointPhase,
    { resumeAfter, pending }: { resumeAfter: boolean; pending?: PendingSuspension },
  ): Promise<{ ended?: Runtime.Result; bytes?: Uint8Array; error?: unknown }> => {
    let covered = session.pendingSinceCheckpoint();
    const failed = () => {
      retryAfter = Date.now() + settings.checkpoints.intervalMs;
    };
    let outcome: SuspendOutcome;
    try {
      outcome = await runner.suspend({
        maxBytes: settings.checkpoints.maxBytes,
        metadata: () => {
          covered = session.pendingSinceCheckpoint();
          return session.metadata(pending);
        },
      });
    } catch (error) {
      // Too large, or not suspendable right now: the run goes on.
      failed();
      logger?.warn?.('Code Mode could not snapshot the program; it keeps running without this checkpoint', { error });
      return { error };
    }
    await running.catch(() => {});
    if (outcome.ok !== 'suspended') return { ended: outcome };
    let { bytes, error } = outcome;
    try {
      if (!bytes) throw error;
      await store!.save(phase, bytes);
      session.checkpointTaken(covered);
      lastCheckpointAt = Date.now();
    } catch (saveError) {
      error = saveError;
      bytes = undefined;
      failed();
      logger?.warn?.('Code Mode could not save a checkpoint', { error: saveError });
    }
    if (resumeAfter) running = runner.resume();
    return { bytes, error };
  };

  let result: Runtime.Result | undefined;
  let failure: unknown;
  let abortedByCaller = false;

  try {
    loop: for (;;) {
      const request = session.suspensionRequest();
      if (request) {
        // Let sibling calls finish, so their results are in the snapshot instead of run again.
        await session.settleRunning(aborted, SETTLE_TIMEOUT_MS);
        session.markSuspended();
        const approval = request.kind === 'approval';
        // An approval is stored as pending until the agent run has taken the request: a rerun that
        // still finds it pending asks again instead of treating the checkpoint as an approval.
        const taken = await takeCheckpoint(approval ? 'pending-approval' : 'suspended', {
          resumeAfter: false,
          pending: request,
        });
        if (taken.ended) {
          // The program finished without the parked call's result.
          result = taken.ended;
          break;
        }
        if (!taken.bytes) {
          runStop.abort();
          // Nothing can resume these calls now; stop them as the handover below would.
          session.abortInFlight();
          nestedAbort.abort();
          const message = `Code Mode could not checkpoint the program to suspend it: ${String((taken.error as Error)?.message ?? taken.error)}`;
          session.endPending({ name: 'Interrupted', message });
          await session.flush();
          return { success: false, error: { name: 'CheckpointError', message }, ...report(session) };
        }
        // Calls still running after the wait run again on resume.
        session.abortInFlight();
        nestedAbort.abort();
        await session.flush();
        // The suspend payload can reach the model (message metadata, `autoResumeSuspendedTools`).
        const rows = report(session, { modelFacing: true });
        const payload: CodeModeSuspendPayload = {
          type: 'code-mode-suspended',
          checkpoint: store!.key,
          call: { key: request.key, tool: request.tool },
          ...(request.payload !== undefined
            ? { suspendPayload: capValue(request.payload, settings.limits.maxEventValueBytes) }
            : {}),
          ...(request.kind === 'suspend' && resumeSchemaObject(request.resumeSchema)
            ? { resumeSchema: resumeSchemaObject(request.resumeSchema) }
            : {}),
          ...(rows.toolCalls ? { toolCalls: rows.toolCalls } : {}),
          ...(rows.toolCallsOmitted ? { toolCallsOmitted: rows.toolCallsOmitted } : {}),
        };
        // Approval shows the nested tool's name and input in the client's existing approval UI. A
        // decline denies the whole `execute` call; the program never sees it.
        const handedOver = async () => {
          if (!approval) return;
          try {
            await store!.save('suspended', taken.bytes!);
          } catch (error) {
            // Left as `pending-approval`, the approval is asked again on resume: safe, just repetitive.
            logger?.warn?.('Code Mode could not mark its checkpoint as suspended', { error });
          }
        };
        try {
          await ctx.agent!.suspend(
            payload,
            approval
              ? {
                  requireToolApproval: {
                    toolName: request.approval!.toolName,
                    // In full: the approver decides on exactly what will run.
                    args: request.approval!.args,
                  },
                }
              : request.resumeSchema !== undefined
                ? { resumeSchema: request.resumeSchema }
                : undefined,
          );
        } catch (error) {
          // The agent loop ran this call eagerly and hands the suspension to its own step, which
          // raises it right away without running `execute` again.
          if ((error as Error)?.name === 'EagerToolExecutionNotRun') await handedOver();
          throw error;
        }
        await handedOver();
        // `suspend()` does not throw; the call is parked once this returns.
        return undefined;
      }

      const pending = session.pendingSinceCheckpoint();
      // A finished call that may have changed something is checkpointed right away, so a restart
      // doesn't repeat it. One checkpoint at a time: calls finishing meanwhile share the next one.
      if (store && settings.checkpoints.onMutation && pending.mutations > 0 && Date.now() >= retryAfter) {
        // Let calls finishing in the same turn of the event loop (a `Promise.all` batch) land first,
        // so they share this checkpoint.
        await new Promise(resolve => setImmediate(resolve));
        const taken = await takeCheckpoint('running', { resumeAfter: true });
        if (taken.ended) {
          result = taken.ended;
          break;
        }
        continue;
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick =
        store && pending.completed > 0
          ? new Promise<'tick'>(resolve => {
              const due = Math.max(lastCheckpointAt + settings.checkpoints.intervalMs, retryAfter);
              timer = setTimeout(() => resolve('tick'), Math.max(0, due - Date.now()));
            })
          : new Promise<never>(() => {});
      const event = await Promise.race([
        running.then(
          outcome => ({ type: 'ended' as const, outcome }),
          error => ({ type: 'failed' as const, error }),
        ),
        session.wake().then(() => ({ type: 'wake' as const })),
        aborted.then(() => ({ type: 'aborted' as const })),
        tick.then(() => ({ type: 'tick' as const })),
      ]);
      clearTimeout(timer);

      switch (event.type) {
        case 'ended':
          if (event.outcome.ok === 'suspended') continue;
          result = event.outcome;
          break loop;
        case 'failed':
          failure = event.error;
          break loop;
        case 'aborted': {
          abortedByCaller = true;
          // Graceful shutdown aborts runs still executing; keep the work done so far for a resume.
          // Not fenced: a superseded execution's final checkpoint can overwrite a newer one.
          if (store) {
            const taken = await takeCheckpoint('running', { resumeAfter: false });
            if (taken.ended) {
              result = taken.ended;
              abortedByCaller = false;
            }
          }
          runStop.abort();
          break loop;
        }
        case 'tick': {
          const taken = await takeCheckpoint('running', { resumeAfter: true });
          if (taken.ended) {
            result = taken.ended;
            break loop;
          }
          break;
        }
        case 'wake':
          break;
      }
    }
  } finally {
    if (onAbort) outerSignal?.removeEventListener('abort', onAbort);
  }

  runStop.abort();
  const limitError = session.limitError;
  if (abortedByCaller) {
    session.endPending({ name: 'AbortError', message: 'The run was aborted before this call finished.' });
  } else if (!limitError && result?.ok === false && result.error.kind === 'TimeoutExceeded') {
    session.endPending({ name: 'TimeoutError', message: 'The program timed out before this call finished.' });
  } else {
    session.endPending({ name: 'Interrupted', message: 'The program ended before this call finished.' });
  }
  nestedAbort.abort();
  await session.flush();
  // A finished program needs no checkpoint; an aborted one keeps it, so a restart can resume.
  if (store && !abortedByCaller) await store.delete().catch(() => {});

  if (limitError) {
    return {
      success: false,
      error: { message: limitError.message, name: limitError.name },
      ...report(session, { logs: result?.logs }),
    };
  }
  if (abortedByCaller) {
    const reason = outerSignal?.reason;
    return {
      success: false,
      error: { name: 'AbortError', message: reason instanceof Error ? reason.message : 'The run was aborted.' },
      ...report(session),
    };
  }
  if (!result) {
    throw failure instanceof Error
      ? failure
      : new Error(`Code Mode program failed: ${String(safeStringify(failure) ?? failure ?? 'unknown error')}`);
  }
  // psychoscript has already fit the value and the logs into `limits.maxOutputBytes`: a value over it
  // arrives as a string ending in psychoscript's notice.
  if (result.ok === true) {
    return { success: true, result: result.value, ...report(session, { logs: result.logs }) };
  }
  const { error } = result;
  return {
    success: false,
    error: {
      message: withSuggestions(error.message, error.suggestions),
      name: error.kind,
      ...(error.location ? { line: error.location.line } : {}),
    },
    ...report(session, { logs: result.logs }),
  };
}

/** psychoscript's hints for a failure, on lines after the message, which is all the model reads. */
function withSuggestions(message: string, suggestions: readonly string[] | undefined): string {
  const extra = (suggestions ?? []).filter(suggestion => suggestion && !message.includes(suggestion));
  return extra.length > 0 ? `${message}\n${extra.join('\n')}` : message;
}

const WHOLE_PROGRAM_FENCE = /^\s*```[\w+-]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```\s*$/;

/**
 * The program without a markdown code fence around all of it, which models sometimes send. Fences
 * inside the program are left alone.
 */
export function stripCodeFence(code: string): string {
  return WHOLE_PROGRAM_FENCE.exec(code)?.[1] ?? code;
}

/**
 * The `execute` tool over an explicit tool record. The program calls `tools.<name>(input)`, which
 * runs the tool through its full execute path with the outer call's context.
 *
 * Programs are checkpointed to `checkpoints.cache`, else the Mastra server cache. With the default
 * `InMemoryServerCache`, nested approval and nested suspend work within the same process, and
 * periodic and shutdown checkpoints stay in process memory; resuming after a restart or on another
 * instance needs a persistent cache (Redis, Valkey, Convex).
 */
export function createPsychoscriptTool(
  options: PsychoscriptToolOptions,
): Tool<{ code: string }, PsychoscriptCodeModeResult> {
  assertSupportedNode();
  const settings = resolveSettings(options);
  const entries = catalogFrom(options.tools, settings.id);

  const tool = createTool({
    id: settings.id,
    description: settings.description,
    inputSchema,
    outputSchema,
    toModelOutput,
    execute: async ({ code }, context): Promise<PsychoscriptCodeModeResult> => {
      const ctx = (context ?? {}) as OuterContext;
      // `undefined` once the call suspended: core skips output validation for a suspended call.
      return (await runProgram({ code, ctx, settings, entries })) as PsychoscriptCodeModeResult;
    },
  });
  return tool as unknown as Tool<{ code: string }, PsychoscriptCodeModeResult>;
}
