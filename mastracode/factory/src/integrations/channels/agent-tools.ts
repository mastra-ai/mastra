import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import {
  ChannelToolAnnouncementProcessor,
  createChannelAttachFileTool,
  createChannelReplyTool,
  resolveChannelRenderContext,
} from '@mastra/core/channels';
import type { AgentChannels, ChannelAdapterConfig } from '@mastra/core/channels';
import type { OutputProcessor } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';

import type { IntegrationTools } from '../base.js';
import { parseCreatedPullRequest } from '../github/session-subscriptions.js';

import { SESSION_LINK_LABEL, sessionLinkFromRequest } from './session-links.js';

/**
 * Factory's lines on top of core's channel reply guidance: pull request links are posted for the
 * agent (a merge wakes the session without `channel`, so woken runs need this too), and how to
 * build links to GitHub, Linear and Factory's own work items.
 */
export function factoryReplyInstructions({ canReply }: { canReply: boolean }): string[] {
  return [
    ...(canReply
      ? [
          "When you open a pull request yourself, its link is posted to this thread for you, and again when it merges, so don't post that link yourself. A pull request a work item or side session opened is not posted here: link it whenever you mention it, from the URL its report or a tool returned, and look the URL up when you only have its number.",
        ]
      : []),
    'Agent shorthand includes checkpoint counts and RED → GREEN or STOPPED.',
    "Build GitHub and GitLab links from the repository the reference belongs to, from the repositories listed in your environment or a tool result; with more than one repository, don't assume which one a bare number belongs to. Build Linear links from the workspace URL pattern in the `linear_get_issue` tool description, or from a URL a tool returned.",
    'Link Factory work items and sessions with the `url` the Factory tools return: [#123](<item url>). When something needs a person, ask them for it here and link the item; only send them to the web UI when the channel cannot do it, and then link the exact page.',
  ];
}

/**
 * Core's reply mode, under the caller's overrides. Tool calls stay out of the
 * thread: a Factory session runs hundreds of them, and a row per call (or a
 * card per call) buries the reply. Progress shows through the typing status
 * instead, which names the tool's current step; the session link carries the
 * full trace. A platform's adapter options can still ask for another display.
 */
export const FACTORY_REPLY_OPTIONS: Pick<ChannelAdapterConfig, 'replyMode' | 'threadLink'> = {
  replyMode: { instructions: factoryReplyInstructions },
  threadLink: { label: SESSION_LINK_LABEL, link: ({ requestContext }) => sessionLinkFromRequest(requestContext) },
};

/**
 * The channels attached to the controller, used to rebuild the chat thread for runs that did not
 * start from a platform message. Unset until the controller mounts them.
 */
type ControllerChannels = () => AgentChannels | null | undefined;

/**
 * The run's thread on this platform, with its chat thread id (`slack:C…:ts`) when known,
 * or null when the run isn't on one. A run started from the platform says so on
 * `requestContext`; a web prompt or a woken run on a linked session costs
 * one thread read.
 */
async function channelThreadOf(
  requestContext: RequestContext,
  platformId: string,
  channels: ControllerChannels,
): Promise<{ threadId?: string } | null> {
  const channel = requestContext.get('channel') as { platform?: string; threadId?: string } | undefined;
  if (channel) return channel.platform === platformId ? { threadId: channel.threadId } : null;
  const controller = requestContext.get('controller') as AgentControllerRequestContext | undefined;
  const threadId = controller?.threadId;
  if (!threadId) return null;
  const linked = await channels()?.buildChannelContextForThread(threadId);
  return linked?.channel.platform === platformId ? { threadId: linked.render.chatThread.id } : null;
}

export interface ChannelAgentTools {
  /** The chat thread the run is on, when known. */
  threadId?: string;
  /**
   * `reply_in_thread`, when reply mode hides reply text. Core's reply mode would add it to each model
   * step, but only on the server that ran the step; a tool call that runs on another server rebuilds
   * the tools from here and would not find it.
   */
  reply: IntegrationTools;
  /** `attach_file`. */
  attachFile: IntegrationTools;
}

/**
 * The tools every channel gives a run on one of its threads, or null when the run isn't on one. The
 * tools find the thread to post into when they are called.
 */
export async function channelAgentTools(
  requestContext: RequestContext,
  {
    platformId,
    channels,
    adapterOptions: { replyMode, textDisplay, threadLink },
  }: {
    platformId: string;
    channels: ControllerChannels;
    adapterOptions: Pick<ChannelAdapterConfig, 'replyMode' | 'textDisplay' | 'threadLink'>;
  },
): Promise<ChannelAgentTools | null> {
  const thread = await channelThreadOf(requestContext, platformId, channels);
  if (!thread) return null;
  return {
    threadId: thread.threadId,
    reply:
      !replyMode || textDisplay === 'show'
        ? {}
        : (createChannelReplyTool(requestContext, {
            resolveRender: context => resolveChannelRenderContext(context, channels),
            link: typeof threadLink === 'function' ? { link: threadLink } : threadLink,
          }) as IntegrationTools),
    attachFile: createChannelAttachFileTool(requestContext, { channels }) as IntegrationTools,
  };
}

/** Posts pull requests the agent opens to the session's chat thread, unless `announcedElsewhere`. */
export function createPullRequestAnnouncer({
  channels,
  announcedElsewhere,
}: {
  channels: ControllerChannels;
  announcedElsewhere?: (requestContext: RequestContext, pullRequestUrl: string) => Promise<boolean>;
}): OutputProcessor {
  const announcements = new ChannelToolAnnouncementProcessor({
    channels,
    announce: ({ toolName, args, result }) => {
      const url = parseCreatedPullRequest({ toolName, input: args, output: result });
      return url ? `Pull request opened: ${url}` : undefined;
    },
  });
  return {
    id: announcements.id,
    processOutputStream: async args => {
      const { part, requestContext } = args;
      if (part.type !== 'tool-result' || !requestContext || part.payload.isError || part.payload.preliminary) {
        return part;
      }
      const url = parseCreatedPullRequest({
        toolName: part.payload.toolName,
        input: part.payload.args,
        output: part.payload.result,
      });
      if (url && (await announcedElsewhere?.(requestContext, url))) return part;
      return announcements.processOutputStream(args);
    },
  };
}
