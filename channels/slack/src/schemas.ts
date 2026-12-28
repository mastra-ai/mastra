import { z } from 'zod';

import { blockKitBlocksSchema } from './block-kit';

/**
 * Zod schemas for Slack channel data stored in ChannelsStorage.
 * These define the shape of the `data` JSON blob in ChannelInstallation records.
 */

// =============================================================================
// Slash Command Schema (stored alongside installation)
// =============================================================================

export const SlashCommandSchema = z.object({
  command: z.string(),
  description: z.string().optional(),
  usageHint: z.string().optional(),
  prompt: z.string().optional(),
});

// =============================================================================
// Installation Data (stored in ChannelInstallation.data when status='active')
// =============================================================================

/** Who owns an installation: a registered Agent (default) or an AgentController. */
export const OwnerTypeSchema = z.enum(['agent', 'agentController']);

export type SlackOwnerType = z.infer<typeof OwnerTypeSchema>;

export const SlackInstallationDataSchema = z.object({
  ownerType: OwnerTypeSchema.optional(),
  appId: z.string(),
  clientId: z.string(),
  clientSecret: z.string(), // encrypted
  signingSecret: z.string(), // encrypted
  teamId: z.string(),
  teamName: z.string().optional(),
  botToken: z.string(), // encrypted
  botUserId: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  slashCommands: z.array(SlashCommandSchema).optional(),
  /** The approval card saved with `setApprovalCard`. A stored card that no longer parses is dropped, not the installation. */
  approvalCard: blockKitBlocksSchema.optional().catch(undefined),
});

export type SlackInstallationData = z.infer<typeof SlackInstallationDataSchema>;

// =============================================================================
// Pending Installation Data (stored in ChannelInstallation.data when status='pending')
// =============================================================================

export const SlackPendingDataSchema = z.object({
  ownerType: OwnerTypeSchema.optional(),
  appId: z.string(),
  clientId: z.string(),
  clientSecret: z.string(), // encrypted
  signingSecret: z.string(), // encrypted
  authorizationUrl: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  slashCommands: z.array(SlashCommandSchema).optional(),
  redirectUrl: z.string().optional(),
});

export type SlackPendingData = z.infer<typeof SlackPendingDataSchema>;

// =============================================================================
// Config Tokens (stored in ChannelConfig.data)
// =============================================================================

export const SlackConfigDataSchema = z.object({
  token: z.string().optional(), // encrypted; may be absent — will rotate on first use
  refreshToken: z.string(), // encrypted
});

export type SlackConfigData = z.infer<typeof SlackConfigDataSchema>;

// =============================================================================
// Parsed Installation (combines ChannelInstallation fields + parsed data)
// =============================================================================

/** Normalized slash command config as stored in installation data. */
export type StoredSlashCommand = z.infer<typeof SlashCommandSchema>;

export interface SlackInstallation {
  id: string;
  /** Owner key: an agent id when ownerType is 'agent' (default), or an AgentController id. */
  agentId: string;
  /** Defaults to 'agent' when absent (pre-existing installations). */
  ownerType?: SlackOwnerType;
  webhookId: string;
  configHash: string;
  installedAt: Date;
  // From parsed data:
  appId: string;
  clientId: string;
  clientSecret: string;
  signingSecret: string;
  teamId: string;
  teamName?: string;
  botToken: string;
  botUserId: string;
  /** Explicit name passed to connect(), takes priority over agent.name */
  name?: string;
  /** Explicit description passed to connect(), takes priority over agent.getDescription() */
  description?: string;
  slashCommands?: StoredSlashCommand[];
  /** Approval card saved with `setApprovalCard`, shown for every approval this app posts. */
  approvalCard?: SlackInstallationData['approvalCard'];
}

export interface SlackPendingInstallation {
  id: string;
  /** Owner key: an agent id when ownerType is 'agent' (default), or an AgentController id. */
  agentId: string;
  /** Defaults to 'agent' when absent (pre-existing installations). */
  ownerType?: SlackOwnerType;
  webhookId: string;
  configHash: string;
  createdAt: Date;
  // From parsed data:
  appId: string;
  clientId: string;
  clientSecret: string;
  signingSecret: string;
  authorizationUrl: string;
  /** Explicit name passed to connect(), takes priority over agent.name */
  name?: string;
  /** Explicit description passed to connect(), takes priority over agent.getDescription() */
  description?: string;
  slashCommands?: StoredSlashCommand[];
  redirectUrl?: string;
}

export interface SlackConfigTokens {
  token?: string;
  refreshToken: string;
  updatedAt: Date;
}
