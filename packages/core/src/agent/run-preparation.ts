import deepEqual from 'fast-deep-equal';
import { MastraFGAPermissions } from '../auth/ee';
import type { MastraFGAPermissionInput } from '../auth/ee';
import type { MastraBrowser } from '../browser/browser';
import type { BrowserContext } from '../browser/processor';
import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import type { IMastraLogger } from '../logger';
import type { Mastra } from '../mastra';
import type { MastraMemory } from '../memory/memory';
import type { MemoryConfigInternal, StorageThreadType } from '../memory/types';
import type { RequestContext } from '../request-context';
import { assertThreadOwnedByResource } from './memory-thread-ownership';
import { MessageList } from './message-list';

/**
 * Steps every agent run takes while it is prepared, whichever runtime starts it.
 */

/**
 * A MessageList for a run: messages get ids from the Mastra id generator, and the prompt keeps or drops
 * unfinished tool calls as the run's memory config says. Neither setting survives a serialize/deserialize
 * round-trip, so a list rebuilt from saved state is created here too.
 */
export function createRunMessageList({
  mastra,
  threadId,
  resourceId,
  memoryConfig,
  logger,
  _agentNetworkAppend,
}: {
  mastra?: Mastra;
  threadId?: string;
  resourceId?: string;
  memoryConfig?: MemoryConfigInternal;
  logger?: IMastraLogger;
  _agentNetworkAppend?: boolean;
}): MessageList {
  return new MessageList({
    threadId,
    resourceId,
    generateMessageId: mastra?.generateId?.bind(mastra),
    filterIncompleteToolCalls: memoryConfig?.filterIncompleteToolCalls,
    logger,
    // @ts-expect-error Flag for agent network messages
    _agentNetworkAppend,
  });
}

/** Memory stores and recalls a run's messages by thread and resource, so a run that uses memory needs both. */
export function throwMissingMemoryIds({
  agentName,
  threadId,
  resourceId,
  logger,
}: {
  agentName: string;
  threadId: string | undefined;
  resourceId: string | undefined;
  logger?: IMastraLogger;
}): never {
  const error = new MastraError({
    id: 'AGENT_MEMORY_MISSING_RESOURCE_ID',
    domain: ErrorDomain.AGENT,
    category: ErrorCategory.USER,
    details: {
      agentName,
      threadId: threadId || '',
      resourceId: resourceId || '',
    },
    text: `A resourceId and a threadId must be provided when using Memory. Saw threadId "${threadId}" and resourceId "${resourceId}"`,
  });
  logger?.trackException(error);
  throw error;
}

/**
 * For a run without a memory thread of its own. A caller's request context, such as the one a tool hands to the
 * agent it calls, can carry the calling run's memory; left in place, the agent's memory processors would read
 * that run's thread and inject its working memory into this prompt. An agent without memory keeps it: that is
 * how memory processors it was given directly, such as MessageHistory, find their thread.
 */
export function clearInheritedMemoryContext(requestContext: RequestContext, memory: MastraMemory | undefined): void {
  if (memory) requestContext.delete('MastraMemory');
}

/**
 * The run's memory thread: the stored thread with the call's metadata merged in, or a new thread saved right
 * away, because output processors such as MessageHistory may save messages before the run finishes and some
 * stores reject messages for a thread they do not have.
 *
 * Pass a thread already read for this run to skip reading it again; a missing one is read again, since it may
 * have been created in the meantime.
 */
export async function saveRunThread({
  memory,
  thread,
  resourceId,
  memoryConfig,
  agentName,
  authorizeMemory,
  storedThread,
}: {
  memory: MastraMemory;
  thread: Partial<StorageThreadType> & { id: string };
  resourceId: string;
  memoryConfig: MemoryConfigInternal | undefined;
  agentName: string;
  authorizeMemory: (permission: MastraFGAPermissionInput) => Promise<void>;
  storedThread?: StorageThreadType | null;
}): Promise<{ thread: StorageThreadType; created: boolean }> {
  if (!storedThread) {
    await authorizeMemory(MastraFGAPermissions.MEMORY_READ);
    storedThread = await memory.getThreadById({ threadId: thread.id });
    if (storedThread) assertThreadOwnedByResource({ thread: storedThread, resourceId, agentName });
  }

  if (!storedThread) {
    await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE);
    const created = await memory.createThread({
      threadId: thread.id,
      metadata: thread.metadata,
      title: thread.title,
      memoryConfig,
      resourceId,
      saveThread: true,
    });
    return { thread: created, created: true };
  }

  if (!thread.metadata || deepEqual(storedThread.metadata, thread.metadata)) {
    return { thread: storedThread, created: false };
  }
  await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE);
  const saved = await memory.saveThread({
    thread: { ...storedThread, metadata: { ...(storedThread.metadata ?? {}), ...thread.metadata } },
    memoryConfig,
  });
  return { thread: saved, created: false };
}

/**
 * Tells `BrowserContextProcessor` about the agent's browser: which provider, the run's session, and for a CLI
 * provider the CDP URL its commands connect to. A browser the caller already put in the request context wins.
 */
export async function setBrowserContext({
  requestContext,
  browser,
  threadId,
}: {
  requestContext: RequestContext;
  browser: MastraBrowser | undefined;
  threadId: string | undefined;
}): Promise<void> {
  if (!browser || requestContext.has('browser')) return;

  // In thread scope only this thread's session counts, so another thread's browser state doesn't leak in.
  const isRunning = () =>
    threadId ? browser.hasThreadSession(threadId) && browser.isBrowserRunning(threadId) : browser.isBrowserRunning();

  const getState = async (): Promise<Partial<BrowserContext> | undefined> => {
    if (!isRunning()) {
      const state = browser.getLastBrowserState(threadId);
      const activeTab = state?.tabs[state.activeTabIndex];
      return {
        isOpen: false,
        currentUrl: activeTab?.url,
        pageTitle: activeTab?.title,
        tabCount: state?.tabs.length,
        closeReason: state?.closeReason,
      };
    }

    try {
      const state = await browser.getBrowserState(threadId);
      const activeTab = state?.tabs[state.activeTabIndex];
      return {
        isOpen: true,
        currentUrl: activeTab?.url ?? (await browser.getCurrentUrl(threadId)) ?? undefined,
        pageTitle: activeTab?.title,
        tabCount: state?.tabs.length,
        activeUrlChangeSource: state?.activeUrlChangeSource,
      };
    } catch {
      return { isOpen: false, closeReason: 'error' };
    }
  };

  const isThreadRunning = isRunning();
  const browserContext: BrowserContext = {
    provider: browser.provider,
    providerType: browser.providerType,
    sessionId: browser.getSessionId(threadId),
    headless: browser.headless,
    ...(await getState()),
    getState,
  };
  // Only a running session has a live CDP endpoint. Runs save their request context, and a hosted browser's
  // CDP URL carries its API key, so the URL is not enumerable: saved and copied contexts leave it out.
  if (browser.providerType === 'cli' && isThreadRunning) {
    Object.defineProperty(browserContext, 'cdpUrl', { value: browser.getCdpUrl(threadId) ?? undefined });
  }
  requestContext.set('browser', browserContext);
}
