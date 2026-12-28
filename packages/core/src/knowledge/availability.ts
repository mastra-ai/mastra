import { parseMemoryRequestContext } from '../memory/types';
import type { ProcessInputStepArgs, Processor } from '../processors';
import { HELD_SCOPES_DELTA_TAG, HELD_SCOPES_SNAPSHOT_TAG } from './held-scopes-state-processor';
import { PINNED_DELTA_TAG, PINNED_SNAPSHOT_TAG } from './pinned';
import type { KnowledgeRunContext } from './run';
import type { Knowledge } from './index';

const signalTags = new Set([HELD_SCOPES_SNAPSHOT_TAG, HELD_SCOPES_DELTA_TAG, PINNED_DELTA_TAG, PINNED_SNAPSHOT_TAG]);
const networkCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

// Only log known status/code values, never the service response, URL or request headers.
function unavailableCause(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return;
  if ('name' in error && error.name === 'AbortError') return;
  if ('status' in error && typeof error.status === 'number') {
    const { status } = error;
    if ([401, 403, 408, 429].includes(status) || (Number.isInteger(status) && status >= 500 && status < 600))
      return `HTTP ${status}`;
    return;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'NetworkError')) return error.name;
  for (const source of [error, 'cause' in error ? error.cause : undefined]) {
    if (
      source &&
      typeof source === 'object' &&
      'code' in source &&
      typeof source.code === 'string' &&
      networkCodes.has(source.code)
    )
      return source.code;
  }
}

/** One instance per resolved input processor list. The first check decides for the whole run, including after a resume. */
export class KnowledgeAvailability implements Processor {
  readonly id = 'knowledge-availability';
  unavailable = false;

  constructor(
    private readonly knowledge: Knowledge,
    private readonly readHeld: boolean,
    private readonly log: (cause: string) => void,
  ) {}

  private held?: { key: string; scopes: Awaited<ReturnType<Knowledge['__heldScopes']>> };

  async heldScopes(context: KnowledgeRunContext) {
    const held = this.held;
    this.held = undefined;
    if (held && held.key === (await this.knowledge.__principalsKey(context))) return held.scopes;
    return this.knowledge.__heldScopes(context);
  }

  async processInputStep({
    messageList,
    tools,
    toolChoice,
    durableState,
    requestContext,
    abortSignal,
  }: ProcessInputStepArgs) {
    this.unavailable = durableState.unavailable === true;
    if (!this.unavailable && !durableState.checked) {
      const memory = parseMemoryRequestContext(requestContext);
      try {
        // State signals run after step processors. Read scopes while we can still remove tools.
        if (this.readHeld && memory?.thread?.id && memory.resourceId) {
          const context = { requestContext, agent: { threadId: memory.thread.id, resourceId: memory.resourceId } };
          const key = await this.knowledge.__principalsKey(context);
          if (key !== undefined) this.held = { key, scopes: await this.knowledge.__heldScopes(context) };
        } else {
          await this.knowledge.resolveScopeDeclarations();
        }
        durableState.checked = true;
      } catch (error) {
        abortSignal?.throwIfAborted();
        const cause = unavailableCause(error);
        if (!cause) throw error;
        this.unavailable = durableState.unavailable = true;
        this.log(cause);
      }
    }
    if (!this.unavailable) return {};
    const stale = messageList.get.all.db().filter(message => {
      const signal = message.content.metadata?.signal;
      return (
        message.role === 'signal' &&
        signal &&
        typeof signal === 'object' &&
        'tagName' in signal &&
        typeof signal.tagName === 'string' &&
        signalTags.has(signal.tagName)
      );
    });
    messageList.removeByIds(stale.map(message => message.id));
    messageList.addSystem({
      role: 'system',
      content:
        'Knowledge is unavailable for this run. You have no Knowledge scopes, pinned pages or Knowledge tools. Do not rely on earlier Knowledge access.',
    });
    const names = new Set(Object.keys(this.knowledge.createTools()));
    const forced = typeof toolChoice === 'object' && names.has(toolChoice.toolName);
    return {
      messageList,
      ...(forced && { toolChoice: 'auto' as const }),
      tools: Object.fromEntries(Object.entries(tools ?? {}).filter(([name]) => !names.has(name))),
    };
  }
}
