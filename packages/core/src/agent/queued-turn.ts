import {
  CONTROLLER_RUN_BINDING_KEY,
  controllerRunBindingSchema,
  controllerWakeOptions,
} from '../agent-controller/worker-run-binding';
import type { ControllerRunBinding } from '../agent-controller/worker-run-binding';
import type { Mastra } from '../mastra';
import type { MastraDBMessage } from '../memory/types';
import { MASTRA_SCOPES_KEY, RequestContext, withoutLiveRequestKeys } from '../request-context';
import { getRequestContextInputSource } from '../request-context/input-source';
import { boundedStringify } from '../utils/safe-stringify';
import type { AgentExecutionOptions } from './agent.types';
import { serializeModelSettings } from './durable/utils/serialize-state';
import { queuedUserOf, restoreQueuedUser } from './queued-user';
import type { QueuedUser } from './queued-user';
import { snapshotRequestContextEntries } from './request-context-snapshot';

/** Beside `metadata.signal`, so it is gone once the message is saved in its thread. */
const QUEUED_TURN_KEY = 'queuedTurn';

/**
 * Options saved as they are when they are JSON. `actor` is missing on purpose: it is trusted for one call only, so
 * a stored one must never authorize a turn.
 */
const SAVED_OPTIONS = [
  'instructions',
  'system',
  'maxSteps',
  'savePerStep',
  'toolChoice',
  'activeTools',
  'toolCallConcurrency',
  'autoResumeSuspendedTools',
  'maxProcessorRetries',
  'includeRawChunks',
  'returnScorerData',
  'providerOptions',
  'disableBackgroundTasks',
  'backgroundTaskPolicy',
  'versions',
] as const satisfies ReadonlyArray<keyof AgentExecutionOptions<any>>;

/** What a queued message's turn needs from its sender on a server that never saw the sender's request. */
export interface QueuedTurn {
  /** The agent it was queued for. Another agent's run can hold the thread meanwhile. */
  agentId: string;
  /** Without the sender's token and signed-in user, which are never stored. */
  requestContext: Record<string, unknown>;
  /** Who to look up when the turn starts. */
  user?: QueuedUser;
  /** The controller session the message belongs to, without a model: the turn takes the one selected when it starts. */
  controller?: Omit<ControllerRunBinding, 'modelId' | 'pins' | 'runId'>;
  scopes?: string[];
  /** Only a run id the sender chose or was told. */
  runId?: string;
  options?: Record<string, unknown>;
}

function savedOptions(options: AgentExecutionOptions<any>): Record<string, unknown> {
  const saved: Record<string, unknown> = {};
  for (const key of SAVED_OPTIONS) {
    const value = options[key];
    if (value === undefined || typeof value === 'function') continue;
    const json = boundedStringify(value);
    if (json !== undefined) saved[key] = JSON.parse(json);
  }

  const modelSettings = serializeModelSettings(options.modelSettings);
  if (modelSettings) saved.modelSettings = modelSettings;

  // A function that decides can't be saved. Asking every time is the only safe stand-in.
  const { requireToolApproval } = options;
  if (requireToolApproval !== undefined) saved.requireToolApproval = requireToolApproval !== false;

  const memoryOptions = boundedStringify(options.memory?.options);
  if (memoryOptions !== undefined) saved.memory = { options: JSON.parse(memoryOptions) };
  return saved;
}

/** Reading a controller entry or its binding as JSON fixes the run's model, so neither may reach the snapshot. */
function savedContext(requestContext: RequestContext | undefined): Record<string, unknown> {
  if (!requestContext) return {};
  const source = getRequestContextInputSource(requestContext) ?? requestContext;
  const entries = [...source.entries()].filter(
    ([key]) => key !== 'controller' && key !== CONTROLLER_RUN_BINDING_KEY && key !== MASTRA_SCOPES_KEY,
  );
  return withoutLiveRequestKeys(snapshotRequestContextEntries(new RequestContext<unknown>(entries)));
}

function controllerOf(requestContext: RequestContext | undefined): QueuedTurn['controller'] {
  const binding = controllerRunBindingSchema.safeParse(requestContext?.getRaw(CONTROLLER_RUN_BINDING_KEY)).data;
  if (!binding) return undefined;
  const { modelId: _modelId, pins: _pins, runId: _runId, ...identity } = binding;
  return identity;
}

export function createQueuedTurn(
  agent: { id: string; getMastraInstance?: () => Mastra | undefined },
  options: AgentExecutionOptions<any> = {},
): QueuedTurn {
  const { requestContext, runId } = options;
  const contextScopes = requestContext?.getRaw(MASTRA_SCOPES_KEY);
  const scopes = Array.isArray(contextScopes) ? [...contextScopes, ...(options.scopes ?? [])] : options.scopes;
  const saved = savedOptions(options);
  const user = queuedUserOf(agent.getMastraInstance?.(), requestContext);
  const controller = controllerOf(requestContext);
  return {
    agentId: agent.id,
    requestContext: savedContext(requestContext),
    ...(user ? { user } : {}),
    ...(controller ? { controller } : {}),
    ...(scopes ? { scopes: [...new Set(scopes)] } : {}),
    ...(runId ? { runId } : {}),
    ...(Object.keys(saved).length > 0 ? { options: saved } : {}),
  };
}

export function withQueuedTurn(message: MastraDBMessage, turn: QueuedTurn): MastraDBMessage {
  const metadata = { ...message.content.metadata, [QUEUED_TURN_KEY]: turn };
  return { ...message, content: { ...message.content, metadata } };
}

export function readQueuedTurn(message: MastraDBMessage): QueuedTurn | undefined {
  const turn = message.content.metadata?.[QUEUED_TURN_KEY];
  return turn && typeof turn === 'object' ? (turn as QueuedTurn) : undefined;
}

export function queuedTurnOptions({ requestContext, scopes, options }: QueuedTurn): AgentExecutionOptions<any> {
  return {
    ...options,
    requestContext: new RequestContext<unknown>(Object.entries(requestContext)),
    ...(scopes ? { scopes } : {}),
  } as AgentExecutionOptions<any>;
}

/** Whether its sender passed nothing. */
function isBare({ requestContext, user, controller, options }: QueuedTurn): boolean {
  return !user && !controller && !options && Object.keys(requestContext).length === 0;
}

/**
 * The options of a turn that starts from what was saved: `queuedTurnOptions`, with the sender signed in again and the
 * controller session rebuilt, including its tools and approval policy.
 */
export async function restoreQueuedTurnOptions(
  mastra: Mastra | undefined,
  turn: QueuedTurn,
  {
    runId,
    threadId,
    resourceId,
    runContext,
  }: {
    runId: string;
    threadId: string;
    resourceId: string;
    /** The context of the run the message waited for, whose controller session a message without options belongs to. */
    runContext?: RequestContext;
  },
): Promise<AgentExecutionOptions<any>> {
  const { agentId } = turn;
  const options = queuedTurnOptions(turn);
  if (isBare(turn)) {
    const session = await controllerSessionOptions(runContext, { agentId, threadId, resourceId });
    return { ...options, ...session, ...(turn.scopes ? { scopes: turn.scopes } : {}) } as AgentExecutionOptions<any>;
  }

  const requestContext = options.requestContext!;
  if (turn.user) await restoreQueuedUser(mastra, turn.user, requestContext);
  const isOfThisThread =
    turn.controller?.agentId === agentId &&
    turn.controller.threadId === threadId &&
    turn.controller.resourceId === resourceId;
  if (!turn.controller || !isOfThisThread) return options;

  const controller = mastra?.getAgentControllerById(turn.controller.controllerId);
  if (!controller) throw new Error(`Controller "${turn.controller.controllerId}" is not registered on this server`);
  const binding: ControllerRunBinding = { ...turn.controller, pins: {}, runId };
  requestContext.setRaw(CONTROLLER_RUN_BINDING_KEY, binding);
  const { signal } = new AbortController();
  const restored = await controller.__restoreWorkerRequestContext(requestContext, binding, signal, runId);
  const toolsets = await controller.__restoreWorkerToolsets(restored);
  const requireToolApproval = controller.__restoreWorkerApprovalPolicy(restored);
  return {
    ...options,
    requestContext: restored,
    ...(toolsets ? { toolsets } : {}),
    ...(requireToolApproval !== undefined ? { requireToolApproval } : {}),
  };
}

/**
 * The options for a message queued without any behind a run of a controller session: that session's, as for any turn it
 * starts. Nothing else of the run is taken over, since it belongs to whoever started or approved it.
 */
export async function controllerSessionOptions(
  runContext: RequestContext | undefined,
  target: { agentId: string; threadId: string; resourceId: string },
): Promise<AgentExecutionOptions<any> | undefined> {
  const binding = runContext?.getRaw(CONTROLLER_RUN_BINDING_KEY);
  if (!runContext || !binding) return undefined;
  const session = new RequestContext<unknown>([['controller', runContext.get('controller')]]);
  session.setRaw(CONTROLLER_RUN_BINDING_KEY, binding);
  return (await controllerWakeOptions(session, target)) as AgentExecutionOptions<any> | undefined;
}
