import { isRestoredWorkerControllerContext } from '../agent-controller/worker-run-binding';
import {
  RequestContext,
  MASTRA_AUTH_TOKEN_KEY,
  MASTRA_INHERITED_MEMORY_KEY,
  MASTRA_VERSIONS_KEY,
  withoutLiveRequestKeys,
} from '../request-context';
import { boundedStringify } from '../utils';
import { restoreRunAgentScopes } from './scopes';

/**
 * Reserved request-context key carrying `Record<runId, DurableExecutionClaim>`.
 * Keyed by runId so a delegated durable sub-agent sharing the parent's
 * RequestContext cannot overwrite the parent's claim.
 */
export const MASTRA_DURABLE_EXECUTIONS_KEY = 'mastra__durableExecutions';

/**
 * Reserved request-context key carrying `Record<runId, SegmentSpanData | null>`: the span pair a
 * resumed or recovered execution reports under (see `durable/segment-spans.ts`).
 */
export const MASTRA_DURABLE_SEGMENTS_KEY = 'mastra__durableSegments';

/**
 * Reserved request-context key carrying `Record<runId, boolean>`: the `autoResumeSuspendedTools` a resumed execution
 * runs with, so a step that suspends persists it on whichever worker runs the step. (#30190)
 */
export const MASTRA_DURABLE_AUTO_RESUME_KEY = 'mastra__durableAutoResume';

/**
 * Reserved request-context key carrying `Record<runId, boolean>`: whether the process that resumed the run holds
 * output processors passed with the resume, so a worker without them leaves structured output to that reader.
 */
export const MASTRA_DURABLE_CALL_OUTPUT_PROCESSORS_KEY = 'mastra__durableCallOutputProcessors';

/**
 * Whether a request-context key holds framework run state (live instances, per-execution ids,
 * per-segment flags) rather than run input. Such keys are never persisted as run input nor copied
 * from a snapshot onto a caller's context.
 */
export function isRunStateKey(key: string): boolean {
  // Holds a live MastraMemory instance, which stringifies into a large, method-less
  // husk of the memory and its storage adapter. Persisting that would bloat the
  // workflow input and hand the resumed run an object whose methods are gone; the
  // resumed agent resolves memory from its own config instead.
  if (key === MASTRA_INHERITED_MEMORY_KEY) return true;
  // Framework-managed per-run memory context is rebuilt from persisted run
  // state. A caller may carry a parent run's serializable value here.
  if (key === 'MastraMemory') return true;
  // Never persist the framework-managed bearer token in durable workflow
  // input; a resumed authenticated request supplies its own fresh token.
  if (key === MASTRA_AUTH_TOKEN_KEY) return true;
  // The merged version overrides (Mastra defaults < requestContext <
  // call-site) are framework state written during prep (step 3). Persisting
  // the merged value would freeze the preparing process's defaults over the
  // executing worker's. The caller's own versions entry is re-added at the
  // call site.
  if (key === MASTRA_VERSIONS_KEY) return true;
  // Execution ids are claimed per execution. A persisted id would be restored
  // over a later execution's id (e.g. the recovered one) and fence it out.
  if (key === MASTRA_DURABLE_EXECUTIONS_KEY) return true;
  // A segment's spans belong to the execution that carried them, not to the run's input.
  if (key === MASTRA_DURABLE_SEGMENTS_KEY) return true;
  if (key === MASTRA_DURABLE_AUTO_RESUME_KEY) return true;
  // Like the auto-resume flag, it describes one resumed segment, not the run's input.
  if (key === MASTRA_DURABLE_CALL_OUTPUT_PROCESSORS_KEY) return true;
  // The channel render context holds live platform adapters, the chat-SDK
  // thread and bound driver callbacks (`wrapStream`, `post`, ...). It is
  // per-run state, not run input: JSON has no way to carry those methods, so a
  // replica that restored it would call `render.wrapStream` on a husk and fail.
  // The resumed run rebuilds it from its thread instead.
  // Spelled as a literal rather than importing CHAT_CHANNEL_RENDER_CONTEXT_KEY:
  // this module must not pull the channel layer (and its chat drivers) in.
  if (key === '__mastra_chat_channel_render') return true;
  return false;
}

/**
 * JSON-safe snapshot of `requestContext.entries()`, for a run that continues
 * somewhere the live context can't follow: a durable step, or a claimed
 * thread owner in another process. Best-effort: entries that fail a JSON
 * round-trip are skipped so a single non-serializable value can't break the
 * snapshot.
 */
export function snapshotRequestContextEntries(
  requestContext: RequestContext | undefined,
  onEntryOmitted?: () => void,
): Record<string, unknown> | undefined {
  if (!requestContext) return undefined;
  const out: Record<string, unknown> = {};
  let any = false;
  for (const [key, value] of requestContext.entries()) {
    if (isRunStateKey(key as string)) continue;
    // Serialize each entry exactly once with a bounded pass: a shared-reference
    // graph would otherwise make JSON.stringify expand exponentially and wedge
    // the event loop on every durable step, and reading the value twice (probe
    // then clone) could disagree if a getter/toJSON is stateful. Entries that
    // produce no JSON (non-serializable, or too large to serialize within
    // budget) are skipped — they wouldn't survive the wire on cross-process
    // engines anyway.
    const json = boundedStringify(value);
    if (json === undefined) {
      onEntryOmitted?.();
      continue;
    }
    out[key as string] = JSON.parse(json);
    any = true;
  }
  return any ? out : undefined;
}

/**
 * Restore a RequestContext from a `snapshotRequestContextEntries` snapshot.
 *
 * `entries` is absent on a durable step input even when the run itself has a
 * context: the snapshot is propagated at the run level, not copied onto every
 * step. `runLevel` is that run-level context, which the execution engine has
 * already rebuilt in the step's scope — falling back to it is what keeps
 * request-scoped resolution (tenant/user, workspace, dynamic model/memory)
 * working for tools rebuilt on a cross-process worker, including a delegated
 * subagent's. Pass `liveRunContext` only for the same run's original context,
 * not an engine-rebuilt context or another caller's context.
 */
export function restoreRequestContext(
  entries?: Record<string, unknown>,
  runLevel?: RequestContext,
  liveRunContext?: RequestContext,
  scopeGrant?: unknown,
): RequestContext {
  if (liveRunContext) return liveRunContext;
  if (entries) {
    // The snapshot entries belong to whoever started the run. Their bearer token
    // (legacy snapshots) and signed-in user are dropped, and the live ones are
    // carried over from the run-level context, so a resumed run acts only as
    // the resuming caller. Tools that forward auth (e.g. same-auth MCP servers)
    // keep the live token on paths where the snapshot takes precedence.
    const restored: RequestContext = new RequestContext<unknown>([
      ...Object.entries(withoutLiveRequestKeys(entries)),
      ...liveRequestEntries(runLevel, entries),
    ]);
    const controller = runLevel?.get('controller');
    if (isRestoredWorkerControllerContext(controller)) {
      restored.set('controller', controller);
    }
    // The snapshot leaves out the run's memory context; the engine rebuilds it on the run-level context.
    // Processors that find the run's thread through it (a channel posting to the thread) need it.
    if (runLevel?.has('MastraMemory')) {
      restored.set('MastraMemory', runLevel.get('MastraMemory'));
    }
    restoreRunAgentScopes(restored, scopeGrant);
    return restored;
  }
  return runLevel ?? new RequestContext();
}

/**
 * The token and user entries that `withoutLiveRequestKeys` drops, read from the live context. Pass the
 * snapshot `entries` being restored to also take any key dropped from them: the auth middleware's legacy
 * `user` alias counts as live only next to `mastra__user`, so a resuming caller that sets just `user`
 * replaces the starter's alias instead of leaving the run with no user.
 */
export function liveRequestEntries(runLevel?: RequestContext, entries?: Record<string, unknown>): [string, unknown][] {
  if (!runLevel) return [];
  const live = Object.fromEntries(runLevel.entries());
  const kept = withoutLiveRequestKeys(live);
  const restoredEntries = entries ? withoutLiveRequestKeys(entries) : {};
  const droppedFromEntries = (key: string) => !!entries && key in entries && !(key in restoredEntries);
  return Object.entries(live).filter(([key]) => !(key in kept) || droppedFromEntries(key));
}
