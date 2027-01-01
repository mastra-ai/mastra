import type { Processor, ProcessInputStepArgs } from '../processors';
import type { RequestContext } from '../request-context';
import type { MemoryStorage } from '../storage/domains/memory/base';

import { getChatModule } from './chat-lazy';
import type { ChatChannelRenderContext } from './output-processor';
import { threadLinkOptions } from './reply-mode';
import type { ChannelThreadLink } from './reply-mode';
import { claimThreadLink, memoryIds } from './reply-tool';
import { DEFAULT_LINK_LABEL, NEW_CHANNEL_THREAD_KEY, THREAD_LINK_PROCESSOR_ID } from './thread-link-processor';

interface ChannelThreadLinkButtonDeps {
  /** The run's chat thread. */
  resolveRender: (requestContext: RequestContext) => Promise<ChatChannelRenderContext | undefined>;
  /** Adapter settings for a platform. */
  adapter: (platform: string) => { threadLink?: ChannelThreadLink; typingStatus?: unknown } | undefined;
  /** Where the run's memory thread records that its link is posted. */
  memoryStore: () => Promise<MemoryStorage | undefined>;
}

/**
 * Posts the link of a new channel thread as a button before the agent's first step
 * (`threadLink.placement: 'start'`). It takes the same claim as the reply tool, so a thread gets one
 * link across processes. When the claim can't be recorded or the post fails, the first reply carries
 * the link instead.
 *
 * Shares its id, and so its `durableState`, with {@link ChannelThreadLinkProcessor}, which then
 * leaves the link off the reply text.
 *
 * @internal
 */
export class ChannelThreadLinkButtonProcessor implements Processor {
  readonly id = THREAD_LINK_PROCESSOR_ID;
  readonly #deps: ChannelThreadLinkButtonDeps;

  constructor(deps: ChannelThreadLinkButtonDeps) {
    this.#deps = deps;
  }

  async processInputStep({ stepNumber, runId, requestContext, messageList, durableState }: ProcessInputStepArgs) {
    // Only the first step: after a failed post, a reply may already carry the link.
    if (stepNumber !== 0 || !requestContext?.get(NEW_CHANNEL_THREAD_KEY)) return;
    const render = await this.#deps.resolveRender(requestContext);
    const adapter = render && this.#deps.adapter(render.platform);
    const options = threadLinkOptions(adapter?.threadLink);
    if (!render || options?.placement !== 'start') return;
    const ids = memoryIds(requestContext, messageList);
    const url = options.link({ requestContext, threadId: ids?.threadId, resourceId: ids?.resourceId });
    const memoryStore = await this.#deps.memoryStore();
    if (!url || !ids || !memoryStore) return;

    try {
      const claim = await claimThreadLink(memoryStore, ids, `${runId ?? ''}:start`);
      if (!claim) return;
      try {
        const { Card, Actions, LinkButton } = await getChatModule();
        await render.chatThread.post(
          Card({ children: [Actions([LinkButton({ url, label: options.label ?? DEFAULT_LINK_LABEL })])] }),
        );
      } catch (error) {
        await claim.release();
        throw error;
      }
    } catch (error) {
      render.logger?.warn('[channels] could not post the thread link button; the first reply carries the link', {
        error,
      });
      return;
    }
    durableState.linked = true;
    // Slack clears a thread's status when the bot posts in it, and the run is only starting.
    if (adapter?.typingStatus !== false) {
      render.chatThread.startTyping('is thinking...').catch(error => {
        render.logger?.debug('[channels] typing status after the thread link button failed', { error });
      });
    }
  }
}
