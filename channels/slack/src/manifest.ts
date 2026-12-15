import type { SlackAppManifest } from './types';

/**
 * Slash command for manifest building.
 * Simplified version of SlashCommandConfig for manifest generation.
 */
export interface SlashCommand {
  command: string;
  description?: string;
  usageHint?: string;
}

/**
 * Default bot scopes required for agent functionality.
 */
export const DEFAULT_BOT_SCOPES = [
  // Messaging
  'chat:write',
  'chat:write.public',
  'im:write',

  // Reading messages
  'channels:history',
  'channels:read',
  'groups:history',
  'groups:read',
  'im:history',
  'im:read',
  'mpim:history',
  'mpim:read',

  // Mentions and users
  'app_mentions:read',
  'users:read',

  // Reactions and files
  'reactions:write',
  'files:read',
  'files:write',

  // Assistant mode (enables thread context for DMs and AI Assistant surface)
  'assistant:write',

  // --- Channel-app tools (slackChannelTools from @mastra/connect) ---
  // The scopes below let the agent's own minted app call the generated Slack
  // connect tools directly. Existing installs receive the wider manifest via
  // config-drift update but Slack grants new scopes only after the workspace
  // admin reinstalls the app.

  // Conversation management
  'channels:manage',
  'channels:join',
  'groups:write',
  'mpim:write',

  // Reactions and pins (read side; write side is above)
  'reactions:read',
  'pins:read',
  'pins:write',

  // Users, presence, and workspace info
  'users:read.email',
  'users:write',
  'team:read',
  'usergroups:read',
  'emoji:read',
  'dnd:read',

  // Slack Connect shared-channel invites (conversations.inviteShared)
  'conversations.connect:manage',
] as const;

/**
 * Default bot events to subscribe to.
 */
export const DEFAULT_BOT_EVENTS = [
  'app_mention',
  'message.channels',
  'message.groups',
  'message.im',
  'message.mpim',
] as const;

export interface BuildManifestOptions {
  /** Display name for the Slack app */
  name: string;

  /** Description shown in Slack */
  description?: string;

  /** URL for event webhooks */
  webhookUrl: string;

  /** URL for OAuth redirect */
  oauthRedirectUrl: string;

  /** URL for slash command webhooks (defaults to webhookUrl) */
  commandsUrl?: string;

  /** Slash commands to register */
  slashCommands?: SlashCommand[];
}

/**
 * Build a Slack app manifest for an agent.
 */
export function buildManifest(options: BuildManifestOptions): SlackAppManifest {
  const { name, description, webhookUrl, oauthRedirectUrl, commandsUrl = webhookUrl, slashCommands = [] } = options;

  const scopes: string[] = [...DEFAULT_BOT_SCOPES];
  const events: string[] = [...DEFAULT_BOT_EVENTS];

  // Add commands scope if we have slash commands
  if (slashCommands.length > 0) {
    scopes.push('commands');
  }

  // Slack docs say 140 but the API rejects at that length for short_desc.
  const MAX_DESC = 139;
  const rawDescription = description ?? `${name} - Powered by Mastra`;
  const shortDescription =
    rawDescription.length > MAX_DESC ? rawDescription.slice(0, MAX_DESC - 3) + '...' : rawDescription;

  const manifest: SlackAppManifest = {
    display_information: {
      name,
      description: shortDescription,
    },
    features: {
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
      },
      bot_user: {
        display_name: name,
        always_online: true,
      },
      // Required by Slack when `assistant:write` scope is present.
      // Surfaces the app in the AI Assistant picker.
      assistant_view: {
        assistant_description: shortDescription,
      },
    },
    oauth_config: {
      redirect_urls: [oauthRedirectUrl],
      scopes: {
        bot: scopes,
      },
    },
    settings: {
      event_subscriptions: {
        request_url: webhookUrl,
        bot_events: events,
      },
      interactivity: {
        is_enabled: true,
        request_url: webhookUrl,
      },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };

  // Add slash commands
  if (slashCommands.length > 0) {
    manifest.features!.slash_commands = slashCommands.map(cmd => ({
      command: cmd.command.startsWith('/') ? cmd.command : `/${cmd.command}`,
      description: cmd.description ?? `Run ${cmd.command}`,
      ...(cmd.usageHint ? { usage_hint: cmd.usageHint } : {}),
      url: commandsUrl,
    }));
  }

  return manifest;
}
