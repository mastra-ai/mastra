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

  /** Declare Slack's `agent_view` feature instead of the default `assistant_view`. */
  agentView?: boolean;
}

/**
 * Build a Slack app manifest for an agent.
 */
export function buildManifest(options: BuildManifestOptions): SlackAppManifest {
  const {
    name,
    description,
    webhookUrl,
    oauthRedirectUrl,
    commandsUrl = webhookUrl,
    slashCommands = [],
    agentView = false,
  } = options;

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
      // Slack rejects a manifest that declares both `assistant_view` and `agent_view`.
      ...(agentView
        ? { agent_view: { agent_description: shortDescription } }
        : { assistant_view: { assistant_description: shortDescription } }),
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

/**
 * Overlay the provider-managed fields of `generated` onto the app's current
 * manifest so connect-time customizations (extra scopes, events, App Home
 * settings, suggested prompts) survive drift updates.
 *
 * Bot scopes and events are merged as a union of the live app's values and the
 * generated ones; scopes or events the provider stops generating are never
 * automatically removed.
 */
export function applyManagedManifestFields(current: SlackAppManifest, generated: SlackAppManifest): SlackAppManifest {
  const union = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])];
  // Slack rejects a manifest that declares both views.
  const {
    assistant_view: currentAssistantView,
    agent_view: currentAgentView,
    ...restFeatures
  } = current.features ?? {};
  const existingPrompts = currentAgentView?.suggested_prompts ?? currentAssistantView?.suggested_prompts;
  const preservedPrompts = existingPrompts ? { suggested_prompts: existingPrompts } : {};

  const viewFeature: Pick<NonNullable<SlackAppManifest['features']>, 'agent_view' | 'assistant_view'> = generated
    .features?.agent_view
    ? {
        agent_view: {
          ...preservedPrompts,
          ...currentAgentView,
          ...generated.features.agent_view,
        },
      }
    : generated.features?.assistant_view
      ? {
          assistant_view: {
            ...preservedPrompts,
            ...currentAssistantView,
            ...generated.features.assistant_view,
          },
        }
      : {};

  return {
    ...current,
    display_information: { ...current.display_information, ...generated.display_information },
    features: {
      ...restFeatures,
      bot_user: { ...restFeatures.bot_user, ...generated.features?.bot_user } as NonNullable<
        SlackAppManifest['features']
      >['bot_user'],
      ...viewFeature,
      slash_commands: generated.features?.slash_commands,
    },
    oauth_config: {
      ...current.oauth_config,
      redirect_urls: generated.oauth_config?.redirect_urls,
      scopes: {
        ...current.oauth_config?.scopes,
        bot: union(current.oauth_config?.scopes?.bot, generated.oauth_config?.scopes?.bot),
      },
    },
    settings: {
      ...current.settings,
      event_subscriptions: {
        ...current.settings?.event_subscriptions,
        request_url: generated.settings?.event_subscriptions?.request_url,
        bot_events: union(
          current.settings?.event_subscriptions?.bot_events,
          generated.settings?.event_subscriptions?.bot_events,
        ),
      },
      interactivity: { ...current.settings?.interactivity, ...generated.settings?.interactivity },
    },
  };
}
