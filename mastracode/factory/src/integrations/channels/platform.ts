import type { ChannelHandler, ChannelHandlerContext } from '@mastra/core/channels';
import type { RequestContext } from '@mastra/core/request-context';

import type { ChannelAccountLink } from '../../storage/domains/channel-identity/base.js';
import type { FactoryProject } from '../../storage/domains/projects/base.js';

// Derive the thread/message types from the core handler signature rather than
// importing them from `chat` directly: mc-web can resolve a different `chat`
// version than @mastra/core, and the two `Thread`/`Message` declarations are
// structurally incompatible (private fields). Using the handler's own types
// keeps everything on one version.
export type HandlerThread = Parameters<ChannelHandler>[0];
export type HandlerMessage = Parameters<ChannelHandler>[1];
/** What the gate needs of a conversation. A slash command has a channel but no thread. */
export type GateThread = Pick<
  HandlerThread,
  'adapter' | 'channelId' | 'id' | 'isDM' | 'mentionUser' | 'post' | 'postEphemeral'
>;

/** The Mastra thread stored for a conversation. */
export interface StoredThread {
  id: string;
  resourceId: string;
  metadata?: Record<string, unknown>;
}

/** The Factory project a conversation belongs to, whoever writes in it. */
export interface ThreadProject {
  orgId: string;
  factoryProjectId: string;
}

/**
 * Lookups of the Factory a message concerns, made only when called: the one its run belongs to, and
 * the sender's own. Either is unset when there is none.
 */
export interface MessageFactories {
  run?: () => Promise<FactoryProject | undefined>;
  home?: () => Promise<FactoryProject | undefined>;
}

/** A message that passed the gate, as {@link ChannelPlatform.prepareMessage} gets it. */
export interface GatedMessage<P extends ThreadProject = ThreadProject> {
  thread: HandlerThread;
  message: HandlerMessage;
  /** Earlier messages of the same sender, batched into this run. */
  skipped: readonly HandlerMessage[];
  ctx: ChannelHandlerContext;
  /** Whether the sender addressed the agent (a mention or a DM). */
  addressed: boolean;
  /** Unset when account linking isn't configured. */
  link?: ChannelAccountLink;
  /** Set on a follow-up in a subscribed thread. */
  storedThread?: StoredThread | null;
  /** What `projectForThread` returned, before its organization was compared with the sender's. */
  project: P | null;
  factories: MessageFactories;
}

/** What the shared channel code needs to know about a chat platform. */
export interface ChannelPlatform<P extends ThreadProject = ThreadProject> {
  /** The adapter key and stored platform value, e.g. `slack`. */
  id: string;
  /** Shown to people, e.g. `Slack`. */
  name: string;
  /** The workspace a raw event came from, which account links are scoped to. */
  accountScope(raw: unknown): string | undefined;
  /** What the sender typed, with the mentions taken out. */
  typedText(message: HandlerMessage): string;
  /** Reactions that confirm a mute and an unmute. */
  muteReactions: { muted: string; unmuted: string };
  /**
   * The project a thread belongs to regardless of who writes in it. It routes the run only for a
   * sender in the same organization.
   *
   * Called before the gate for mentions, follow-ups, approval clicks and slash commands, but not for
   * DMs. Those calls pass the run's `requestContext`, which it may mark, even when it returns null.
   * Called again without one when a new thread's session is created, DMs included.
   */
  projectForThread?(thread: {
    accountScope: string | undefined;
    /** The platform's thread id. For a slash command, the id of the channel it was sent in. */
    threadId: string;
    requestContext?: RequestContext;
  }): Promise<P | null>;
  /**
   * Runs for a message once its sender passed the gate and the typing status is up. It does not run
   * for approval clicks, slash commands, or a mute or unmute. It may rewrite the message's text and
   * attachments. Returns whether to dispatch the message; throwing refuses it and tells the sender it
   * failed.
   */
  prepareMessage?(message: GatedMessage<P>): Promise<boolean>;
}
