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
 *    Conversation runs are also *scoped*: every channel a tool reads or posts
 *    to must pass the conversation scope's `assertReadable`/`assertPostable`
 *    checks (default: only the conversation's own channel), so a user chatting
 *    with the agent can't reach other channels or other people's DMs.
 * 2. Otherwise: `context.agent.agentId` plus the registered Slack channel
 *    provider (`SlackProvider`, registered by `channels()` under the
 *    `slack-channels` key) → `getAgentBotToken(agentId)`. No conversation
 *    scope applies: the tools run as the agent's app.
 */
import { channelToolScopeResolver } from '@mastra/core/channels';
import type { ChannelToolScope, CreateChannelToolsOptions } from '@mastra/core/channels';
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
import { applyToolFilter, expandToolPatterns } from './toolset.js';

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
 * mutually exclusive, matching the other connect toolsets. The
 * {@link CreateChannelToolsOptions} fields (`channels`, `channelIds`,
 * `access`, `directMessages`, `scope`) take the same values as
 * `createSlackTools` from `@mastra/slack` and govern calls made **inside a
 * Slack conversation**: every channel a tool reads or posts to is checked
 * against the conversation's scope, so by default (`channels: 'session'`) the
 * tools stay in the conversation's own channel and can never read other
 * people's DMs with the bot. `directMessages: 'anyone'` additionally allows
 * `slack_open_dm`. Outside a conversation (workflows, schedules, Studio) the
 * tools run as the agent's app with no conversation to scope to, and these
 * options don't apply.
 */
export type SlackChannelToolsOptions = CreateChannelToolsOptions & {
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
 * The two resolver outcomes that mean "this run is not linked to a channel
 * thread" — the only failures allowed to fall through to the
 * agent-installation path. Anything else (adapter not registered, channels
 * not initialized, storage down) could hide a real Slack conversation whose
 * scope must gate the call, so it fails closed. Connect's tests pin both
 * messages; if core rewords them, calls fail loudly instead of fail-open.
 */
function isNotChannelLinkedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  return (
    // channelToolScopeResolver: the agent has no channels at all.
    message.includes('Channel tools only work for an agent with channels') ||
    // AgentChannels.getAdapterFromContext: the run carries no channel context.
    message.includes('No channel context')
  );
}

/**
 * Resolves the credentials of one tool call: the bot token, plus the Slack
 * conversation scope when the run is linked to one (its channel checks are
 * enforced before the tool executes). Never log or embed the token anywhere —
 * it is a live credential.
 */
async function resolveCallAuth(
  scopeResolver: ReturnType<typeof channelToolScopeResolver>,
  context: ToolExecutionContext | undefined,
): Promise<{ token: string; scope?: ChannelToolScope }> {
  // Path 1: the Slack conversation this run is linked to — use its installed
  // app's own token so the tool acts as the app the user is talking to.
  let scope: ChannelToolScope | undefined;
  try {
    const resolved = await scopeResolver.resolve(context);
    if (resolved.platform === 'slack') scope = resolved;
  } catch (error) {
    // Fail closed: only "not linked to a channel thread" may fall through.
    if (!isNotChannelLinkedError(error)) throw error;
  }
  const conversationToken = scope && (scope.adapter as { webClient?: { token?: string } }).webClient?.token;
  if (scope && conversationToken) return { token: conversationToken, scope };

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
        // A Slack conversation keeps its scope checks even when the token
        // comes from the agent's own installation.
        if (token) return { token, scope };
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
 * What a tool may touch when it runs inside a Slack conversation. Outside a
 * conversation there is nothing to scope to and no policy applies.
 *
 * - `read` / `post`: the channel named by `field` must pass the scope's
 *   `assertReadable` / `assertPostable`. `optionalField` marks tools whose
 *   channel input is optional and workspace-wide when omitted — those must
 *   name a channel inside a conversation.
 * - `allow`: workspace metadata lookups (channel/user/team/emoji/usergroup
 *   directories) and self-scoped state, matching what `createSlackTools`'
 *   `findChannel`/`findUser` already expose in conversations.
 * - `dm`: only with `directMessages: 'anyone'`.
 * - `block`: can't be checked against a channel scope, so it only runs
 *   outside conversations.
 */
type ConversationPolicy =
  | { check: 'read' | 'post'; field: string; optionalField?: boolean }
  | { check: 'allow' }
  | { check: 'dm' }
  | { check: 'block'; reason: string };

function slackChatId(id: string): string {
  return id.startsWith('slack:') ? id : `slack:${id}`;
}

/** Rejects a conversation-scoped call that the scope's settings don't allow. */
async function enforceConversationPolicy(
  toolId: string,
  policy: ConversationPolicy,
  input: unknown,
  scope: ChannelToolScope,
): Promise<void> {
  switch (policy.check) {
    case 'allow':
      return;
    case 'block':
      throw new MastraConnectError(
        'invalid_options',
        `${toolId} is not available inside a Slack conversation: ${policy.reason} ` +
          `Run it outside a conversation (a workflow, schedule, or Studio run) instead. ${scope.describe()}`,
      );
    case 'dm':
      if (scope.settings.directMessages !== 'anyone') {
        throw new MastraConnectError(
          'invalid_options',
          `${toolId} is not allowed in this conversation: opening direct messages requires ` +
            `slackChannelTools({ directMessages: 'anyone' }). ${scope.describe()}`,
        );
      }
      return;
    default: {
      const raw = (input as Record<string, unknown> | undefined)?.[policy.field];
      if (typeof raw !== 'string' || raw === '') {
        throw new MastraConnectError(
          'invalid_options',
          `Inside a Slack conversation, ${toolId} must name a channel in ${policy.field} ` +
            `so the call can be checked against the conversation's scope. ${scope.describe()}`,
        );
      }
      const id = slackChatId(raw);
      if (policy.check === 'read') await scope.assertReadable(id);
      else await scope.assertPostable(id);
    }
  }
}

/**
 * The generated factories bind their proxy at build time, but the bot token
 * can only be resolved from the `ToolExecutionContext` of each call. So each
 * tool is built once for its schemas, and its `execute` resolves that call's
 * credentials, enforces the conversation scope when the run is inside a Slack
 * conversation, and rebinds the factory to a fresh executor carrying the
 * call's token.
 */
function bindToAgentApp<T extends { execute?: (input: never, context?: ToolExecutionContext) => Promise<unknown> }>(
  toolId: string,
  factory: (proxy: PlatformProxy) => T,
  policy: ConversationPolicy,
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
    const auth = await resolveCallAuth(scopeResolver, context);
    if (auth.scope) await enforceConversationPolicy(toolId, policy, input, auth.scope);
    const proxy = createSlackDirectProxy({
      resolveToken: async () => auth.token,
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
  const { fetch: fetchImpl, allowTools, disallowTools, ...channelOptions } = options ?? {};
  const scopeResolver = channelToolScopeResolver(channelOptions);
  const bind = <T extends { execute?: (input: never, context?: ToolExecutionContext) => Promise<unknown> }>(
    toolId: string,
    factory: (proxy: PlatformProxy) => T,
    policy: ConversationPolicy,
  ) => bindToAgentApp(toolId, factory, policy, scopeResolver, fetchImpl);

  const read = (field: string, optionalField?: boolean): ConversationPolicy => ({
    check: 'read',
    field,
    ...(optionalField && { optionalField }),
  });
  const post = (field: string): ConversationPolicy => ({ check: 'post', field });
  const allow: ConversationPolicy = { check: 'allow' };

  // The bot-capable subset of the generated map in providers/slack/tools.ts
  // (one entry per factory there, minus SLACK_CHANNEL_TOOLS_EXCLUDED and
  // slack_invite_shared, whose conversations.connect:write scope needs Slack
  // admin approval at install, so the default manifest omits it), each
  // with the channel it must stay inside when the run is a Slack conversation.
  const tools = {
    slack_add_reaction: bind('slack_add_reaction', addReactionTool, post('channel_id')),
    slack_archive_channel: bind('slack_archive_channel', archiveChannelTool, post('channel_id')),
    slack_create_channel: bind('slack_create_channel', createChannelTool, {
      check: 'block',
      reason: 'it creates a new workspace channel, which no conversation scope can cover.',
    }),
    slack_delete_message: bind('slack_delete_message', deleteMessageTool, post('channel_id')),
    slack_delete_scheduled_message: bind('slack_delete_scheduled_message', deleteScheduledMessageTool, post('channel')),
    slack_get_channel_info: bind('slack_get_channel_info', getChannelInfoTool, read('channel_id')),
    slack_get_channel_members: bind('slack_get_channel_members', getChannelMembersTool, read('channel_id')),
    slack_get_conversation_history: bind(
      'slack_get_conversation_history',
      getConversationHistoryTool,
      read('channel_id'),
    ),
    slack_get_dnd_info: bind('slack_get_dnd_info', getDndInfoTool, allow),
    slack_get_message_permalink: bind('slack_get_message_permalink', getMessagePermalinkTool, read('channel_id')),
    slack_get_reactions: bind('slack_get_reactions', getReactionsTool, read('channel_id')),
    slack_get_team_info: bind('slack_get_team_info', getTeamInfoTool, allow),
    slack_get_thread_replies: bind('slack_get_thread_replies', getThreadRepliesTool, read('channel_id')),
    slack_get_upload_url: bind('slack_get_upload_url', getUploadUrlTool, allow),
    slack_get_user_info: bind('slack_get_user_info', getUserInfoTool, allow),
    slack_get_user_presence: bind('slack_get_user_presence', getUserPresenceTool, allow),
    slack_get_user_profile: bind('slack_get_user_profile', getUserProfileTool, allow),
    slack_invite_to_channel: bind('slack_invite_to_channel', inviteToChannelTool, post('channel_id')),
    slack_join_channel: bind('slack_join_channel', joinChannelTool, post('channel_id')),
    slack_leave_channel: bind('slack_leave_channel', leaveChannelTool, post('channel_id')),
    slack_list_channels: bind('slack_list_channels', listChannelsTool, allow),
    slack_list_custom_emoji: bind('slack_list_custom_emoji', listCustomEmojiTool, allow),
    slack_list_files: bind('slack_list_files', listFilesTool, read('channel_id', true)),
    slack_list_pins: bind('slack_list_pins', listPinsTool, read('channel_id')),
    slack_list_scheduled_messages: bind(
      'slack_list_scheduled_messages',
      listScheduledMessagesTool,
      read('channel_id', true),
    ),
    slack_list_user_group_members: bind('slack_list_user_group_members', listUserGroupMembersTool, allow),
    slack_list_user_groups: bind('slack_list_user_groups', listUserGroupsTool, allow),
    slack_list_user_reactions: bind('slack_list_user_reactions', listUserReactionsTool, {
      check: 'block',
      reason: "it returns messages from every channel a user reacted in, which can't be checked per channel.",
    }),
    slack_list_users: bind('slack_list_users', listUsersTool, allow),
    slack_lookup_user_by_email: bind('slack_lookup_user_by_email', lookupUserByEmailTool, allow),
    slack_mark_as_read: bind('slack_mark_as_read', markAsReadTool, post('channel_id')),
    slack_open_dm: bind('slack_open_dm', openDmTool, { check: 'dm' }),
    slack_pin_message: bind('slack_pin_message', pinMessageTool, post('channel_id')),
    slack_post_message: bind('slack_post_message', postMessageTool, post('channel')),
    slack_remove_from_channel: bind('slack_remove_from_channel', removeFromChannelTool, post('channel_id')),
    slack_remove_reaction: bind('slack_remove_reaction', removeReactionTool, post('channel_id')),
    slack_rename_channel: bind('slack_rename_channel', renameChannelTool, post('channel_id')),
    slack_schedule_message: bind('slack_schedule_message', scheduleMessageTool, post('channel_id')),
    slack_search_channels: bind('slack_search_channels', searchChannelsTool, allow),
    slack_send_ephemeral_message: bind('slack_send_ephemeral_message', sendEphemeralMessageTool, post('channel_id')),
    slack_send_message: bind('slack_send_message', sendMessageTool, post('channel_id')),
    slack_set_channel_purpose: bind('slack_set_channel_purpose', setChannelPurposeTool, post('channel_id')),
    slack_set_channel_topic: bind('slack_set_channel_topic', setChannelTopicTool, post('channel_id')),
    slack_set_user_presence: bind('slack_set_user_presence', setUserPresenceTool, allow),
    slack_unarchive_channel: bind('slack_unarchive_channel', unarchiveChannelTool, post('channel_id')),
    slack_unpin_message: bind('slack_unpin_message', unpinMessageTool, post('channel_id')),
    slack_update_message: bind('slack_update_message', updateMessageTool, post('channel_id')),
  };
  // slack_invite_shared was removed. Expand filters against the former keys so names and globs that
  // matched only it keep working, then drop it.
  const formerKeys = [...Object.keys(tools), 'slack_invite_shared'];
  const withoutRetired = (names: string[] | undefined, label: string) =>
    names && expandToolPatterns(names, formerKeys, label).filter(name => name !== 'slack_invite_shared');
  return applyToolFilter(tools, {
    allowTools: withoutRetired(allowTools, 'allowTools'),
    disallowTools: withoutRetired(disallowTools, 'disallowTools'),
  });
}
