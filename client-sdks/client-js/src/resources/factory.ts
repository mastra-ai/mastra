import { DEFAULT_BOARD_ID, fromWireWorkItem, isWireAuditPage, toWireCreateInput } from '@internal/factory-contract';
import type {
  BoardCatalogResponse,
  CreateBoardBody,
  IntakeRouteInput,
  IntakeRoutePatch,
  IntakeRouteReorderBody,
  IntakeRerouteResponse,
  IntakeRerouteApplyResponse,
  IntakeOrderResponse,
  IntakeOrderBody,
  IntakeNotRoutedResponse,
  IntakeSkippedResponse,
  IntakeRouteAgainResponse,
  IntakeDryRunBody,
  IntakeDryRunResponse,
  IntakeTestBody,
  IntakeTestResponse,
  IntakeRouteResponse,
  InstalledBoardInfo,
  IntakeRouteListResponse,
  ReplaceBoardBody,
  StoredBoardResponse,
  BoardPhasesRequest,
  BoardPhasesResponse,
  BoardSnapshot,
  CreateWorkItemInput,
  FactoryBoard,
  FactorySkillInfo,
  FactorySkillsResponse,
  FactorySkillWriteResponse,
  FactoryDecisionAction,
  FactoryDecisionPage,
  FactoryDecisionStatus,
  FactoryDecisionSummary,
  FactoryRuleStage,
  FactoryTransitionResult,
  RunQueueResponse,
  SessionActivityResponse,
  SubmittedTransition,
  UpdateWorkItemInput,
  WireAuditPage,
  WireWorkItem,
  WorkItem,
  WorkItemActivityResponse,
  WorkItemFilterOptionsResponse,
  WorkItemListResponse,
  WorkItemRunStateResponse,
  WorkItemSessionRepositoryResponse,
  WorkItemStartersResponse,
} from '@internal/factory-contract';
import type { ClientOptions } from '../types';
import { MastraClientError } from '../types';
import { createSseTransform } from '../utils/stream-transforms';
import type { SseFrame } from '../utils/stream-transforms';

import { BaseResource } from './base';
import type { KnowledgeChangeNotice } from './knowledge';

export type {
  BoardCatalogResponse,
  FactorySkillInfo,
  FactorySkillsResponse,
  FactorySkillWriteResponse,
  CreateBoardBody,
  IntakeRouteInput,
  IntakeRoutePatch,
  IntakeRouteReorderBody,
  IntakeRerouteResponse,
  IntakeRerouteApplyResponse,
  IntakeOrderResponse,
  IntakeOrderBody,
  IntakeNotRoutedResponse,
  IntakeSkippedResponse,
  IntakeRouteAgainResponse,
  IntakeDryRunBody,
  IntakeDryRunResponse,
  IntakeTestBody,
  IntakeTestResponse,
  IntakeRouteResponse,
  IntakeDecisionInfo,
  InstalledBoardInfo,
  InstalledPhaseInfo,
  IntakeRouteInfo,
  IntakeRouteListResponse,
  ReplaceBoardBody,
  StoredBoardResponse,
  BoardPhasesFilter,
  BoardPhasesRequest,
  BoardPhasesResponse,
  BoardPhasesSort,
  BoardSnapshot,
  CreateWorkItemInput,
  FactoryBoard,
  FactoryDecisionAction,
  FactoryDecisionPage,
  FactoryDecisionStatus,
  FactoryDecisionSummary,
  FactoryRuleStage,
  RuleCondition,
  RuleGroup,
  RuleOperator,
  RuleValue,
  FactoryTransitionResult,
  RunQueueResponse,
  SessionActivityResponse,
  SubmittedTransition,
  TransitionOutcome,
  AuditAction,
  AuditActorType,
  AuditTarget,
  BoardPhaseKind,
  CardChangeRequest,
  ProviderPerson,
  PullRequestFacts,
  PullRequestStatus,
  ChangeRequestProvider,
  PullRequestSubscription,
  FactoryModelScope,
  FactoryProject,
  FactoryProjectPayload,
  FactoryUserSession,
  LinkedRepositoryPayload,
  ModelPack,
  WorkspaceChange,
  SessionRowStatus,
  SourceFilters,
  WireAuditActor,
  WireAuditEvent,
  WireAuditPage,
  UpdateWorkItemInput,
  WorkItem,
  WorkItemActivityResponse,
  WorkItemBoardSource,
  WorkItemFilterOptionsResponse,
  WorkItemRunStateResponse,
  WorkItemSessionRef,
  WorkItemSessionRepositoryResponse,
  WorkItemStageEntry,
  WorkItemStartersResponse,
} from '@internal/factory-contract';

/** The board read's answer. It holds the cards' bodies only when they were asked for. */
export interface BoardPhasesAnswer extends Omit<BoardPhasesResponse, 'workItems'> {
  workItems?: WorkItem[];
}

/** Which cards a list read asks for; there is no read of the whole project. */
export type WorkItemListQuery =
  | { sessionId: string }
  | { scope: 'sessions' }
  | { started: 'false'; q: string }
  | { source: string[] }
  | { workItemId: string[] };

export interface TransitionWorkItemInput {
  board: FactoryBoard;
  stage: FactoryRuleStage;
  expectedRevision: number;
  requestId: string;
  cause: string;
  /** Re-enter the lane the card is already in, so its rule runs again. */
  reenter?: boolean;
}

export interface FactoryOptions {
  /** Where the host serves Factory's routes. Defaults to Factory's own `/web/factory`. */
  basePath?: string;
}

interface Read {
  signal?: AbortSignal;
}

interface FeedRead extends Read {
  /** How long the feed may send nothing, its pings included, before it fails. 60 seconds when left out. */
  idleTimeoutMs?: number;
}

/** The server pings the feed every 25 s, so a feed this quiet has nobody on the other end. */
const FEED_IDLE_TIMEOUT_MS = 60_000;

/** How a move the server answered `202` for ended, as the feed's `move` frame tells it. */
export type FactoryMoveAnswer =
  | { inputId: string; status: 'accepted' }
  | { inputId: string; status: 'rejected'; code: string; reason: string };

/** One event of a project's feed: `feed` says the board changed, and `move` answers a move. */
export type FactoryFeedEvent = { type: 'feed' } | { type: 'move'; answer: FactoryMoveAnswer };

/** A `move` frame's answer; nothing for one this client can't make sense of. */
function parseMoveAnswer(data: string): FactoryMoveAnswer | undefined {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { inputId, status, code, reason } = value as Record<string, unknown>;
  if (typeof inputId !== 'string') return undefined;
  if (status === 'accepted') return { inputId, status };
  if (status === 'rejected' && typeof code === 'string' && typeof reason === 'string') {
    return { inputId, status, code, reason };
  }
  return undefined;
}

function readFeedFrame({ event, data }: SseFrame): FactoryFeedEvent | undefined {
  if (data === undefined) return undefined;
  if (event === 'feed') return { type: 'feed' };
  if (event !== 'move') return undefined;
  const answer = parseMoveAnswer(data);
  return answer && { type: 'move', answer };
}

/** A `change` frame's notice; nothing for one this client can't make sense of. */
function readKnowledgeChange({ event, data }: SseFrame): KnowledgeChangeNotice | undefined {
  if (event !== 'change' || data === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { kind, op, at } = value as Record<string, unknown>;
  if (typeof kind !== 'string' || typeof op !== 'string' || typeof at !== 'string') return undefined;
  return value as KnowledgeChangeNotice;
}

/** The error a feed fails with when nothing, not even a ping, arrives for `idleTimeoutMs`. */
function idleError(idleTimeoutMs: number): FactoryRequestError {
  return new FactoryRequestError(0, '', `The feed sent nothing, not even a ping, for ${idleTimeoutMs} ms.`);
}

/**
 * What `read` makes of each frame. With `idleTimeoutMs`, every frame, a ping included, says the server is still there,
 * and a stream that goes that long without one fails with a {@link FactoryRequestError}.
 */
function readFrames<T>(
  read: (frame: SseFrame) => T | undefined,
  idleTimeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): TransformStream<SseFrame, T> {
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const stopTimer = () => clearTimeout(idleTimer);
  // A caller may reuse one signal across connections, so a finished stream lets go of it.
  const finish = () => {
    stopTimer();
    signal?.removeEventListener('abort', stopTimer);
  };
  let heard = () => {};
  return new TransformStream<SseFrame, T>({
    start(controller) {
      if (idleTimeoutMs === undefined) return;
      heard = () => {
        stopTimer();
        idleTimer = setTimeout(() => {
          finish();
          controller.error(idleError(idleTimeoutMs));
        }, idleTimeoutMs);
      };
      signal?.addEventListener('abort', stopTimer, { once: true });
      heard();
    },
    transform(frame, controller) {
      heard();
      const value = read(frame);
      if (value !== undefined) controller.enqueue(value);
    },
    flush: finish,
    cancel: finish,
  });
}

type BoardFlow = NonNullable<InstalledBoardInfo['flow']>;

/**
 * The loop parts a server older than the catalog's `flow` ran by fixed phase ids: Work's, and the
 * retired Review board's. The Factory UI ships with the CLI while `@mastra/factory` versions on its
 * own, so it can meet such a server.
 */
const LEGACY_FLOWS: Readonly<Record<string, BoardFlow>> = {
  [DEFAULT_BOARD_ID]: {
    triage: 'triage',
    build: 'execute',
    selfReview: 'review',
    pullRequestReview: 'pr-review',
    completed: 'done',
    canceled: 'canceled',
  },
  review: { pullRequestReview: 'review', completed: 'done', canceled: 'canceled' },
};

/** A catalog entry with its loop parts, filled in for a board an older server sent without them. */
function withLegacyFlow(board: InstalledBoardInfo): InstalledBoardInfo {
  const legacy = board.flow ? undefined : LEGACY_FLOWS[board.id];
  if (!legacy) return board;
  const flow: BoardFlow = Object.fromEntries(
    Object.entries(legacy).filter(([, phase]) => board.phases.some(candidate => candidate.id === phase)),
  );
  return { ...board, flow };
}

/** A request Factory refused, keeping its error code (such as `revision_mismatch`) and, when it lists them, each conflict. */
export class FactoryRequestError extends MastraClientError {
  readonly code: string | undefined;
  readonly conflicts: string[];

  constructor(status: number, statusText: string, message: string, body?: unknown) {
    super(status, statusText, message, body);
    this.name = 'FactoryRequestError';
    const refusal = body as { error?: unknown; conflicts?: unknown } | undefined;
    this.code = typeof refusal?.error === 'string' ? refusal.error : undefined;
    this.conflicts = Array.isArray(refusal?.conflicts)
      ? refusal.conflicts.filter((conflict): conflict is string => typeof conflict === 'string')
      : [];
  }

  /** The server's own reasons when it lists them, its message otherwise. */
  get reasons(): string {
    return this.conflicts.length > 0 ? this.conflicts.join(' ') : this.message;
  }
}

/** A failure with no answer from Factory, status 0, keeping what threw as its cause. */
function unanswered(message: string, cause: Error): FactoryRequestError {
  return Object.assign(new FactoryRequestError(0, '', message), { cause });
}

/**
 * Factory answers failures with `{ message }` or `{ error }`; that text, not the raw body, becomes the error's message.
 * A request Factory never answered, or answered with something unreadable, fails as a {@link FactoryRequestError}
 * too, so a caller reads one error. A cancellation stays one, so React Query can tell it from a failure.
 */
export function toFactoryRequestError(error: unknown): unknown {
  if (error instanceof MastraClientError) {
    const body = error.body as { message?: unknown; error?: unknown } | undefined;
    const said = [body?.message, body?.error].find((text): text is string => typeof text === 'string' && text !== '');
    const message = said ?? `Request failed (${error.status})`;
    return new FactoryRequestError(error.status, error.statusText, message, error.body);
  }
  if (error instanceof TypeError) return unanswered('Factory could not be reached.', error);
  if (error instanceof SyntaxError) return unanswered("Factory's answer could not be read.", error);
  return error;
}

/**
 * One Factory project's board: its cards, phases, moves, decisions and run queue.
 * Every host (Factory itself, Platform) serves the same routes, under its own `basePath`.
 */
export class Factory extends BaseResource {
  private readonly project: string;

  constructor(
    options: ClientOptions,
    readonly factoryProjectId: string,
    { basePath = '/web/factory' }: FactoryOptions = {},
  ) {
    // React Query owns retries for Factory's board; one attempt per call keeps failures visible to it.
    super({ ...options, apiPrefix: basePath, retries: options.retries ?? 0 });
    this.project = `/projects/${encodeURIComponent(factoryProjectId)}`;
  }

  public override async request<T>(...args: Parameters<BaseResource['request']>): Promise<T> {
    try {
      return await super.request<T>(...args);
    } catch (error) {
      throw toFactoryRequestError(error);
    }
  }

  async listWorkItems(only: WorkItemListQuery, { signal }: Read = {}): Promise<BoardSnapshot> {
    const pairs: Array<[string, string]> =
      'source' in only
        ? only.source.map(source => ['source', source])
        : 'workItemId' in only
          ? only.workItemId.map(id => ['workItemId', id])
          : Object.entries(only);
    const params = new URLSearchParams(pairs);
    // No id and no source asked for: no card. Sent bare, the request would read the whole project.
    if (params.size === 0) return { workItems: [] };
    const { workItems, total } = await this.request<
      Partial<Omit<WorkItemListResponse, 'workItems'>> & { workItems: WireWorkItem[] }
    >(`${this.project}/work-items?${params}`, { signal });
    return { workItems: workItems.map(fromWireWorkItem), ...(total === undefined ? {} : { total }) };
  }

  /**
   * Which cards each phase of a board view lists, in the view's order, and how many match.
   * `cards` also asks for the body of every card the answer names.
   */
  async boardPhases(
    request: BoardPhasesRequest,
    { cards, signal }: Read & { cards: boolean },
  ): Promise<BoardPhasesAnswer> {
    // One order of parameters per view: the browser revalidates an address it has already read.
    const params = new URLSearchParams({ sort: request.sort });
    if (request.q) params.set('q', request.q);
    for (const [filter, picked] of Object.entries(request.filters).sort(([left], [right]) =>
      left.localeCompare(right),
    )) {
      for (const value of picked) params.append(filter, value);
    }
    for (const [phase, count] of Object.entries(request.windows).sort(([left], [right]) => left.localeCompare(right))) {
      params.append('window', `${phase}:${count}`);
    }
    if (request.item) params.set('item', request.item);
    if (cards) params.set('cards', 'true');
    const { workItems, ...answer } = await this.request<
      Omit<BoardPhasesResponse, 'workItems'> & { workItems?: WireWorkItem[] }
    >(`${this.project}/boards/${encodeURIComponent(request.board)}/phases?${params}`, { signal });
    return workItems ? { ...answer, workItems: workItems.map(fromWireWorkItem) } : answer;
  }

  /** The labels and people the project's cards can be filtered by. */
  filterOptions({ signal }: Read = {}): Promise<WorkItemFilterOptionsResponse> {
    return this.request(`${this.project}/work-items/filter-options`, { signal });
  }

  /** What the draft page's starter buttons count on the project's default board. */
  starters({ signal }: Read = {}): Promise<WorkItemStartersResponse> {
    return this.request(`${this.project}/work-items/starters`, { signal });
  }

  sessionRepository(workItemId: string, { signal }: Read = {}): Promise<WorkItemSessionRepositoryResponse> {
    return this.request(`${this.project}/work-items/${encodeURIComponent(workItemId)}/session-repository`, { signal });
  }

  /** What the card's board engine recorded it doing; empty on an engine that records nothing. */
  runState(workItemId: string, { signal }: Read = {}): Promise<WorkItemRunStateResponse> {
    return this.request(`${this.project}/work-items/${encodeURIComponent(workItemId)}/run-state`, { signal });
  }

  /** When the project's cards were created and completed since `since`, and how many cards it has in all. */
  activity(since: number, { signal }: Read = {}): Promise<WorkItemActivityResponse> {
    const query = new URLSearchParams({ since: new Date(since).toISOString() });
    return this.request(`${this.project}/work-items/activity?${query}`, { signal });
  }

  /** Create a work item; the server upserts on its external source identity so repeats reuse the card. */
  async createWorkItem(input: CreateWorkItemInput): Promise<WorkItem> {
    const { workItem } = await this.request<{ workItem: WireWorkItem }>(`${this.project}/work-items`, {
      method: 'POST',
      body: toWireCreateInput(input),
    });
    return fromWireWorkItem(workItem);
  }

  /**
   * Move a card. The server answers at once, or (202) takes the move on and answers it later on
   * the feed stream under the returned input id. A refused move is an answer, not an error.
   */
  async transitionWorkItem(
    workItemId: string,
    input: TransitionWorkItemInput,
  ): Promise<FactoryTransitionResult | SubmittedTransition> {
    let body: { result?: FactoryTransitionResult; inputId?: string };
    try {
      body = await this.request(`${this.project}/work-items/${encodeURIComponent(workItemId)}/transition`, {
        method: 'POST',
        body: input,
      });
    } catch (error) {
      const refused = error instanceof MastraClientError ? (error.body as { result?: FactoryTransitionResult }) : null;
      if (refused?.result) return refused.result;
      throw error;
    }
    if (body.result) return body.result;
    if (typeof body.inputId === 'string') return { status: 'submitted', inputId: body.inputId };
    throw new Error('Factory answered a move with neither a result nor an input id');
  }

  /** Patch a work item's non-stage metadata, session refs, title, or description. */
  async updateWorkItem(workItemId: string, patch: UpdateWorkItemInput): Promise<WorkItem> {
    const { workItem } = await this.request<{ workItem: WireWorkItem }>(
      `/work-items/${encodeURIComponent(workItemId)}`,
      { method: 'PATCH', body: patch },
    );
    return fromWireWorkItem(workItem);
  }

  /** Remove a work item from the board. */
  async deleteWorkItem(workItemId: string): Promise<void> {
    await this.request(`/work-items/${encodeURIComponent(workItemId)}`, { method: 'DELETE' });
  }

  decisions(
    options: { statuses?: FactoryDecisionStatus[]; before?: string; limit?: number } = {},
    { signal }: Read = {},
  ): Promise<FactoryDecisionPage> {
    const query = new URLSearchParams();
    if (options.statuses?.length) query.set('statuses', options.statuses.join(','));
    if (options.before) query.set('before', options.before);
    if (options.limit) query.set('limit', String(options.limit));
    return this.request(`${this.project}/decisions${query.size > 0 ? `?${query}` : ''}`, { signal });
  }

  actOnDecision(decisionId: string, action: FactoryDecisionAction): Promise<{ decision: FactoryDecisionSummary }> {
    return this.request(`${this.project}/decisions/${encodeURIComponent(decisionId)}/${action}`, { method: 'POST' });
  }

  /** The project's automated runs waiting for a run slot, oldest first, and the runs holding one. */
  runQueue({ signal }: Read = {}): Promise<RunQueueResponse> {
    return this.request(`${this.project}/run-queue`, { signal });
  }

  /** Audit events of the project, newest first; `before` takes the previous page's `nextCursor`. */
  async auditEvents(
    options: { actorIds?: string[]; before?: string; limit?: number } = {},
    { signal }: Read = {},
  ): Promise<WireAuditPage> {
    const query = new URLSearchParams();
    if (options.actorIds?.length) query.set('actorIds', options.actorIds.join(','));
    if (options.before) query.set('before', options.before);
    if (options.limit) query.set('limit', String(options.limit));
    const page: unknown = await this.request(`${this.project}/audit${query.size > 0 ? `?${query}` : ''}`, { signal });
    if (!isWireAuditPage(page)) throw new Error('Factory sent an audit page that is not a WireAuditPage');
    return page;
  }

  /** Which sessions are running or parked, and which cards they hold. */
  sessionActivity({ signal }: Read = {}): Promise<SessionActivityResponse> {
    return this.request(`${this.project}/session-activity`, { signal });
  }

  /**
   * The project's live feed until it ends or `signal` aborts: whether the board changed and how a move ended.
   * A refusal fails as a {@link FactoryRequestError}, and so does a feed that sends nothing, not even the server's
   * keep-alive ping, for `idleTimeoutMs`.
   */
  feedEvents({ signal, idleTimeoutMs = FEED_IDLE_TIMEOUT_MS }: FeedRead = {}): Promise<
    ReadableStream<FactoryFeedEvent>
  > {
    return this.eventStream(`${this.project}/feed-events`, readFeedFrame, signal, idleTimeoutMs);
  }

  /**
   * The project's Knowledge writes the caller can read, from when it opens until it ends or `signal` aborts.
   * Re-read what each one names. A refusal fails as a {@link FactoryRequestError}.
   */
  knowledgeChanges({ signal }: Read = {}): Promise<ReadableStream<KnowledgeChangeNotice>> {
    return this.eventStream(`${this.project}/knowledge/events`, readKnowledgeChange, signal);
  }

  private async eventStream<T>(
    path: string,
    read: (frame: SseFrame) => T | undefined,
    signal: AbortSignal | undefined,
    idleTimeoutMs?: number,
  ): Promise<ReadableStream<T>> {
    // A server that never answers fails like a silent one, so the caller can reconnect.
    const connecting = new AbortController();
    const connectTimer =
      idleTimeoutMs === undefined
        ? undefined
        : setTimeout(() => connecting.abort(idleError(idleTimeoutMs)), idleTimeoutMs);
    let response: Response;
    try {
      response = await this.request<Response>(path, {
        stream: true,
        headers: { Accept: 'text/event-stream' },
        signal: signal ? AbortSignal.any([signal, connecting.signal]) : connecting.signal,
      });
    } catch (error) {
      throw connecting.signal.aborted ? connecting.signal.reason : error;
    } finally {
      clearTimeout(connectTimer);
    }
    if (!response.body) {
      throw new FactoryRequestError(response.status, response.statusText, 'The stream has no body.');
    }
    return response.body
      .pipeThrough(createSseTransform((frame: SseFrame) => frame))
      .pipeThrough(readFrames(read, idleTimeoutMs, signal));
  }

  /** The boards the project has installed, with each board's phases. */
  async boardCatalog({ signal }: Read = {}): Promise<BoardCatalogResponse> {
    const catalog = await this.request<BoardCatalogResponse>(`${this.project}/boards`, { signal });
    return { ...catalog, boards: catalog.boards.map(withLegacyFlow) };
  }

  /** One board's stored definition, with the revision to send back when saving it. */
  board(boardKey: string, { signal }: Read = {}): Promise<StoredBoardResponse> {
    return this.request(`${this.project}/boards/${encodeURIComponent(boardKey)}`, { signal });
  }

  /** Replaces a board's definition; refuses with `revision_mismatch` when someone saved it first. */
  replaceBoard(boardKey: string, body: ReplaceBoardBody): Promise<StoredBoardResponse> {
    return this.request(`${this.project}/boards/${encodeURIComponent(boardKey)}`, { method: 'PATCH', body });
  }

  /** The project's intake routes in the order they are tried, and whether the caller may change them. */
  intakeRoutes({ signal }: Read = {}): Promise<IntakeRouteListResponse> {
    return this.request(`${this.project}/intake-routes`, { signal });
  }

  /** Adds a board to the project. */
  createBoard(body: CreateBoardBody): Promise<StoredBoardResponse> {
    return this.request(`${this.project}/boards`, { method: 'POST', body });
  }

  /** Resets a built-in or app board to its code definition. */
  resetBoard(boardKey: string, expectedRevision: number): Promise<StoredBoardResponse> {
    return this.request(`${this.project}/boards/${encodeURIComponent(boardKey)}/reset`, {
      method: 'POST',
      body: { expectedRevision },
    });
  }

  /** Deletes a board; refuses with `revision_mismatch` when someone saved it first. */
  async deleteBoard(boardKey: string, expectedRevision: number): Promise<void> {
    await this.request(`${this.project}/boards/${encodeURIComponent(boardKey)}?expectedRevision=${expectedRevision}`, {
      method: 'DELETE',
    });
  }

  createIntakeRoute(body: IntakeRouteInput): Promise<IntakeRouteResponse> {
    return this.request(`${this.project}/intake-routes`, { method: 'POST', body });
  }

  updateIntakeRoute(routeId: string, body: IntakeRoutePatch): Promise<IntakeRouteResponse> {
    return this.request(`${this.project}/intake-routes/${encodeURIComponent(routeId)}`, { method: 'PATCH', body });
  }

  async deleteIntakeRoute(routeId: string, expectedRevision: number): Promise<void> {
    await this.request(
      `${this.project}/intake-routes/${encodeURIComponent(routeId)}?expectedRevision=${expectedRevision}`,
      { method: 'DELETE' },
    );
  }

  /** Puts a board's rules (or, without `boardKey`, the whole project's) in a new order. */
  reorderIntakeRoutes(body: IntakeRouteReorderBody): Promise<IntakeRouteListResponse> {
    return this.request(`${this.project}/intake-routes/reorder`, { method: 'POST', body });
  }

  /** Untouched cards the current rules would now file on a different board. */
  reroutePreview({ signal }: Read = {}): Promise<IntakeRerouteResponse> {
    return this.request(`${this.project}/intake-routes/reroute`, { signal });
  }

  applyReroute(): Promise<IntakeRerouteApplyResponse> {
    return this.request(`${this.project}/intake-routes/reroute`, { method: 'POST' });
  }

  /** The order intake asks the project's boards, and which evaluator files new items. */
  intakeOrder({ signal }: Read = {}): Promise<IntakeOrderResponse> {
    return this.request(`${this.project}/intake-order`, { signal });
  }

  setIntakeOrder(body: IntakeOrderBody): Promise<IntakeOrderResponse> {
    return this.request(`${this.project}/intake-order`, { method: 'PUT', body });
  }

  /** Items no board took, newest first; `cursor` takes the previous page's `nextCursor`. */
  notRouted(
    options: { limit?: number; cursor?: string } = {},
    { signal }: Read = {},
  ): Promise<IntakeNotRoutedResponse> {
    const query = new URLSearchParams();
    if (options.limit) query.set('limit', String(options.limit));
    if (options.cursor) query.set('cursor', options.cursor);
    return this.request(`${this.project}/intake/not-routed${query.size > 0 ? `?${query}` : ''}`, { signal });
  }

  /** Runs a Not routed item through today's rules again. */
  routeAgain(decisionId: string): Promise<IntakeRouteAgainResponse> {
    return this.request(`${this.project}/intake/not-routed/${encodeURIComponent(decisionId)}/route-again`, {
      method: 'POST',
    });
  }

  /** Items a rule matched but whose board or phase could not take them. */
  skipped({ signal }: Read = {}): Promise<IntakeSkippedResponse> {
    return this.request(`${this.project}/intake/skipped`, { signal });
  }

  /** What the saved (or the sent, unsaved) rules and order would do with the project's recent items. */
  intakeDryRun(body: IntakeDryRunBody, { signal }: Read = {}): Promise<IntakeDryRunResponse> {
    return this.request(`${this.project}/intake/dry-run`, { method: 'POST', body, signal });
  }

  /** Where one item, by URL or id, would land under the saved (or the sent) rules. */
  intakeTest(body: IntakeTestBody, { signal }: Read = {}): Promise<IntakeTestResponse> {
    return this.request(`${this.project}/intake/test`, { method: 'POST', body, signal });
  }

  /** The skills catalog with this project's edits, and whether the caller may edit them. */
  skills({ signal }: Read = {}): Promise<FactorySkillsResponse> {
    return this.request(`/skills?projectId=${encodeURIComponent(this.factoryProjectId)}`, { signal });
  }

  /** Creates a skill for this project. */
  async createSkill(body: { name: string; content: string }): Promise<FactorySkillInfo> {
    const { skill } = await this.request<FactorySkillWriteResponse>(`${this.project}/skills`, { method: 'POST', body });
    if (!skill) throw new Error('Factory did not return the created skill');
    return skill;
  }

  /**
   * Saves this project's edit of a skill, or updates a skill it created. `files` replaces a created skill's other
   * files; leave it out to keep them.
   */
  async saveSkill(
    name: string,
    content: string,
    files?: Record<string, string>,
  ): Promise<FactorySkillInfo | undefined> {
    const { skill } = await this.request<FactorySkillWriteResponse>(
      `${this.project}/skills/${encodeURIComponent(name)}`,
      { method: 'PUT', body: { content, ...(files ? { files } : {}) } },
    );
    return skill ?? undefined;
  }

  /** Reverts this project's edit of a skill, or deletes a skill it created. */
  async revertSkill(name: string): Promise<FactorySkillInfo | undefined> {
    const { skill } = await this.request<FactorySkillWriteResponse>(
      `${this.project}/skills/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    );
    return skill ?? undefined;
  }
}
