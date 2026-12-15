/**
 * Slack connect tools executed as the calling agent's own channel app.
 *
 * `slackChannelTools()` returns the bot-capable subset of the generated Slack
 * connect tools (`packages/connect/src/providers/slack/tools/*`), bound to the
 * local Slack Web API executor instead of the platform proxy. Each call
 * authenticates with the bot token of the calling agent's `slack-channels`
 * installation — the Mastra-minted per-agent Slack app — so no platform
 * `slack` tools connection is required.
 *
 * The token resolves per call, in order:
 * 1. In a Slack conversation: the conversation's adapter (its installed app's
 *    web client token), via the same scope resolution the channel tools use.
 * 2. Otherwise: `context.agent.agentId` plus the registered Slack channel
 *    provider (`SlackProvider`, registered by `channels()` under the
 *    `slack-channels` key) → `getAgentBotToken(agentId)`.
 */
import { channelToolScopeResolver } from '@mastra/core/channels';
import type { ToolExecutionContext } from '@mastra/core/tools';

import { MastraConnectError } from './errors.js';
import { addReactionTool } from './providers/slack/tools/add-reaction.js';
import { archiveChannelTool } from './providers/slack/tools/archive-channel.js';
import { createChannelTool } from './providers/slack/tools/create-channel.js';
import { deleteMessageTool } from './providers/slack/tools/delete-message.js';
import { deleteScheduledMessageTool } from './providers/slack/tools/delete-scheduled-message.js';
import { getChannelInfoTool } from './providers/slack/tools/get-channel-info.js';
import { getChannelMembersTool } from './providers/slack/tools/get-channel-members.js';
import { getConversationHistoryTool } from './providers/slack/tools/get-conversation-history.js';
import { getDndInfoTool } from './providers/slack/tools/get-dnd-info.js';
import { getMessagePermalinkTool } from './providers/slack/tools/get-message-permalink.js';
import { getReactionsTool } from './providers/slack/tools/get-reactions.js';
import { getTeamInfoTool } from './providers/slack/tools/get-team-info.js';
import { getThreadRepliesTool } from './providers/slack/tools/get-thread-replies.js';
import { getUploadUrlTool } from './providers/slack/tools/get-upload-url.js';
import { getUserInfoTool } from './providers/slack/tools/get-user-info.js';
import { getUserPresenceTool } from './providers/slack/tools/get-user-presence.js';
import { getUserProfileTool } from './providers/slack/tools/get-user-profile.js';
import { inviteSharedTool } from './providers/slack/tools/invite-shared.js';
import { inviteToChannelTool } from './providers/slack/tools/invite-to-channel.js';
import { joinChannelTool } from './providers/slack/tools/join-channel.js';
import { leaveChannelTool } from './providers/slack/tools/leave-channel.js';
import { listChannelsTool } from './providers/slack/tools/list-channels.js';
import { listCustomEmojiTool } from './providers/slack/tools/list-custom-emoji.js';
import { listFilesTool } from './providers/slack/tools/list-files.js';
import { listPinsTool } from './providers/slack/tools/list-pins.js';
import { listScheduledMessagesTool } from './providers/slack/tools/list-scheduled-messages.js';
import { listUserGroupMembersTool } from './providers/slack/tools/list-user-group-members.js';
import { listUserGroupsTool } from './providers/slack/tools/list-user-groups.js';
import { listUserReactionsTool } from './providers/slack/tools/list-user-reactions.js';
import { listUsersTool } from './providers/slack/tools/list-users.js';
import { lookupUserByEmailTool } from './providers/slack/tools/lookup-user-by-email.js';
import { markAsReadTool } from './providers/slack/tools/mark-as-read.js';
import { openDmTool } from './providers/slack/tools/open-dm.js';
import { pinMessageTool } from './providers/slack/tools/pin-message.js';
import { postMessageTool } from './providers/slack/tools/post-message.js';
import { removeFromChannelTool } from './providers/slack/tools/remove-from-channel.js';
import { removeReactionTool } from './providers/slack/tools/remove-reaction.js';
import { renameChannelTool } from './providers/slack/tools/rename-channel.js';
import { scheduleMessageTool } from './providers/slack/tools/schedule-message.js';
import { searchChannelsTool } from './providers/slack/tools/search-channels.js';
import { sendEphemeralMessageTool } from './providers/slack/tools/send-ephemeral-message.js';
import { sendMessageTool } from './providers/slack/tools/send-message.js';
import { setChannelPurposeTool } from './providers/slack/tools/set-channel-purpose.js';
import { setChannelTopicTool } from './providers/slack/tools/set-channel-topic.js';
import { setUserPresenceTool } from './providers/slack/tools/set-user-presence.js';
import { unarchiveChannelTool } from './providers/slack/tools/unarchive-channel.js';
import { unpinMessageTool } from './providers/slack/tools/unpin-message.js';
import { updateMessageTool } from './providers/slack/tools/update-message.js';
import type { PlatformProxy } from './runtime/platform-proxy.js';
import { createSlackDirectProxy } from './runtime/slack-direct-proxy.js';
import { applyToolFilter } from './toolset.js';

/**
 * Generated Slack tools that can never run as a channel app: their Web API
 * methods only accept user tokens (xoxp-), and a channel app installation
 * holds a bot token (xoxb-). Kept here for documentation and tests; these ids
 * are simply not part of the toolset below.
 *
 * - `slack_search_messages` → `search.messages` (user token only)
 * - `slack_search_files` → `search.files` (user token only)
 * - `slack_create_reminder` → `reminders.add` (user token only)
 * - `slack_set_status` → `users.profile.set` (user token only)
 */
export const SLACK_CHANNEL_TOOLS_EXCLUDED = [
  'slack_create_reminder',
  'slack_search_files',
  'slack_search_messages',
  'slack_set_status',
] as const;

/**
 * Options for {@link slackChannelTools}. `allowTools` and `disallowTools` are
 * mutually exclusive, matching the other connect toolsets.
 */
export type SlackChannelToolsOptions = {
  /**
   * Transport override for tests and demos. Requests are always pinned to
   * `https://slack.com/api/` regardless of the implementation passed here.
   */
  fetch?: typeof globalThis.fetch;
} & (
  | {
      /** Restrict the returned toolset to these tool keys. Entries containing `*` are globs. */
      allowTools?: string[];
      disallowTools?: never;
    }
  | {
      allowTools?: never;
      /** Remove these tool keys from the returned toolset. Entries containing `*` are globs. */
      disallowTools?: string[];
    }
);

/** The structural shape of a registered Slack channel provider we can take a bot token from. */
interface SlackTokenSource {
  getAgentBotToken(agentId: string): Promise<string | null>;
}

function isSlackTokenSource(provider: unknown): provider is SlackTokenSource {
  return (
    typeof provider === 'object' &&
    provider !== null &&
    (provider as { id?: unknown }).id === 'slack' &&
    typeof (provider as { getAgentBotToken?: unknown }).getAgentBotToken === 'function'
  );
}

/**
 * Resolves the bot token for one tool call. Never log or embed the result
 * anywhere — it is a live credential.
 */
async function resolveAgentBotToken(
  scopeResolver: ReturnType<typeof channelToolScopeResolver>,
  context: ToolExecutionContext | undefined,
): Promise<string> {
  // Path 1: the Slack conversation this run is linked to — use its installed
  // app's own token so the tool acts as the app the user is talking to.
  try {
    const scope = await scopeResolver.resolve(context);
    if (scope.platform === 'slack') {
      const token = (scope.adapter as { webClient?: { token?: string } }).webClient?.token;
      if (token) return token;
    }
  } catch {
    // Not a channel-backed run (or channels not configured): fall through.
  }

  // Path 2: outside a Slack conversation — the calling agent's active
  // installation on the registered Slack channel provider. Prefer
  // `resolveChannels()` over the synchronous snapshot: with a ChannelsResolver
  // (the `channels()` setup) the snapshot can be undefined before the first
  // resolution and stale after connections change.
  const agentId = context?.agent?.agentId;
  const mastra = context?.mastra as
    | {
        resolveChannels?(): Promise<Record<string, unknown>>;
        getChannelProviders?(): Record<string, unknown> | undefined;
      }
    | undefined;
  if (agentId && mastra) {
    let providers: Record<string, unknown> | undefined;
    try {
      providers = await mastra.resolveChannels?.();
    } catch {
      // Resolution failure (e.g. platform unreachable): the last snapshot may
      // still hold a usable provider.
    }
    providers ??= mastra.getChannelProviders?.();
    for (const provider of Object.values(providers ?? {})) {
      if (isSlackTokenSource(provider)) {
        const token = await provider.getAgentBotToken(agentId);
        if (token) return token;
      }
    }
  }

  throw new MastraConnectError(
    'invalid_options',
    'No Slack channel app token for this call: the run is not linked to a Slack conversation, ' +
      'and no registered Slack channel provider has an active installation for the calling agent. ' +
      'Connect the agent through the slack-channels channel first.',
  );
}

/**
 * The generated factories bind their proxy at build time, but the bot token
 * can only be resolved from the `ToolExecutionContext` of each call. So each
 * tool is built once for its schemas, and its `execute` rebinds the factory
 * to a fresh executor whose token resolver captures that call's context.
 */
function bindToAgentApp<T extends { execute?: (input: never, context?: ToolExecutionContext) => Promise<unknown> }>(
  factory: (proxy: PlatformProxy) => T,
  scopeResolver: ReturnType<typeof channelToolScopeResolver>,
  fetchImpl: typeof globalThis.fetch | undefined,
): T {
  // Never dispatched: execute below replaces the binding before any request.
  const unreachableProxy = createSlackDirectProxy({
    resolveToken: async () => {
      throw new MastraConnectError('invalid_options', 'Slack channel-app tool executed without a call context.');
    },
  });
  const tool = factory(unreachableProxy);
  tool.execute = async (input: never, context?: ToolExecutionContext) => {
    const proxy = createSlackDirectProxy({
      resolveToken: () => resolveAgentBotToken(scopeResolver, context),
      fetch: fetchImpl,
    });
    return factory(proxy).execute!(input, context);
  };
  return tool;
}

/**
 * The generated Slack connect tools, executed directly against the Slack Web
 * API as the calling agent's own channel app (`slack-channels` installation).
 * No platform `slack` tools connection is used; requests are pinned to
 * `https://slack.com/api/` and authenticate with the installation's bot
 * token, resolved per call.
 *
 * User-token-only tools are excluded — see
 * {@link SLACK_CHANNEL_TOOLS_EXCLUDED}. Tools needing scopes a pre-existing
 * app was installed without fail with `missing_scope` until the workspace
 * reinstalls the app.
 *
 * ```ts
 * import { slackChannelTools } from '@mastra/connect';
 *
 * const agent = new Agent({
 *   tools: { ...slackChannelTools() },
 *   // connected via channels({ providers: { 'slack-channels': { ... } } })
 * });
 * ```
 */
export function slackChannelTools(options?: SlackChannelToolsOptions) {
  const scopeResolver = channelToolScopeResolver();
  const bind = <T extends { execute?: (input: never, context?: ToolExecutionContext) => Promise<unknown> }>(
    factory: (proxy: PlatformProxy) => T,
  ) => bindToAgentApp(factory, scopeResolver, options?.fetch);

  // The bot-capable subset of the generated map in providers/slack/tools.ts
  // (one entry per factory there, minus SLACK_CHANNEL_TOOLS_EXCLUDED).
  const tools = {
    slack_add_reaction: bind(addReactionTool),
    slack_archive_channel: bind(archiveChannelTool),
    slack_create_channel: bind(createChannelTool),
    slack_delete_message: bind(deleteMessageTool),
    slack_delete_scheduled_message: bind(deleteScheduledMessageTool),
    slack_get_channel_info: bind(getChannelInfoTool),
    slack_get_channel_members: bind(getChannelMembersTool),
    slack_get_conversation_history: bind(getConversationHistoryTool),
    slack_get_dnd_info: bind(getDndInfoTool),
    slack_get_message_permalink: bind(getMessagePermalinkTool),
    slack_get_reactions: bind(getReactionsTool),
    slack_get_team_info: bind(getTeamInfoTool),
    slack_get_thread_replies: bind(getThreadRepliesTool),
    slack_get_upload_url: bind(getUploadUrlTool),
    slack_get_user_info: bind(getUserInfoTool),
    slack_get_user_presence: bind(getUserPresenceTool),
    slack_get_user_profile: bind(getUserProfileTool),
    slack_invite_shared: bind(inviteSharedTool),
    slack_invite_to_channel: bind(inviteToChannelTool),
    slack_join_channel: bind(joinChannelTool),
    slack_leave_channel: bind(leaveChannelTool),
    slack_list_channels: bind(listChannelsTool),
    slack_list_custom_emoji: bind(listCustomEmojiTool),
    slack_list_files: bind(listFilesTool),
    slack_list_pins: bind(listPinsTool),
    slack_list_scheduled_messages: bind(listScheduledMessagesTool),
    slack_list_user_group_members: bind(listUserGroupMembersTool),
    slack_list_user_groups: bind(listUserGroupsTool),
    slack_list_user_reactions: bind(listUserReactionsTool),
    slack_list_users: bind(listUsersTool),
    slack_lookup_user_by_email: bind(lookupUserByEmailTool),
    slack_mark_as_read: bind(markAsReadTool),
    slack_open_dm: bind(openDmTool),
    slack_pin_message: bind(pinMessageTool),
    slack_post_message: bind(postMessageTool),
    slack_remove_from_channel: bind(removeFromChannelTool),
    slack_remove_reaction: bind(removeReactionTool),
    slack_rename_channel: bind(renameChannelTool),
    slack_schedule_message: bind(scheduleMessageTool),
    slack_search_channels: bind(searchChannelsTool),
    slack_send_ephemeral_message: bind(sendEphemeralMessageTool),
    slack_send_message: bind(sendMessageTool),
    slack_set_channel_purpose: bind(setChannelPurposeTool),
    slack_set_channel_topic: bind(setChannelTopicTool),
    slack_set_user_presence: bind(setUserPresenceTool),
    slack_unarchive_channel: bind(unarchiveChannelTool),
    slack_unpin_message: bind(unpinMessageTool),
    slack_update_message: bind(updateMessageTool),
  };
  return applyToolFilter(tools, { allowTools: options?.allowTools, disallowTools: options?.disallowTools });
}
