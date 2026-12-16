/**
 * Constants inlined from @mastra/core to avoid import compatibility
 * issues with older core versions that don't export them yet.
 *
 * - Reserved RequestContext keys are inlined from @mastra/core/request-context.
 * - Workspace tool constants are inlined from @mastra/core/workspace.
 */

export const MASTRA_RESOURCE_ID_KEY = 'mastra__resourceId';

export const MASTRA_THREAD_ID_KEY = 'mastra__threadId';

/**
 * Agent scopes set by trusted middleware. Never accepted from a request body.
 */
export const MASTRA_SCOPES_KEY = 'mastra__scopes';

/**
 * The Knowledge principals the signed-in caller holds, for the Studio Knowledge routes: a `string[]` of
 * principal addresses, or `'all'` for an admin who may read the whole instance. Set it in
 * `auth.authorize` (after authentication). With auth configured, a caller without it is refused.
 */
export const MASTRA_KNOWLEDGE_PRINCIPALS_KEY = 'mastra__knowledgePrincipals';

export const MASTRA_USER_KEY = 'mastra__user';

/**
 * Authenticated user normalized to the stable `MastraUser` shape via the auth
 * provider's `toMastraUser()`. Surfaced to `DynamicArgument` callbacks as the
 * optional `user` argument. The raw provider-specific user stays at
 * {@link MASTRA_USER_KEY}.
 */
export const MASTRA_NORMALIZED_USER_KEY = 'mastra__normalizedUser';

export const MASTRA_USER_PERMISSIONS_KEY = 'mastra__userPermissions';

export const MASTRA_USER_ROLES_KEY = 'mastra__userRoles';

export const MASTRA_AUTH_TOKEN_KEY = 'mastra__authToken';

export const MASTRA_IS_STUDIO_KEY = 'mastra__isStudio';

/**
 * Carries a delegating agent's memory into a delegated sub-agent run. Set only
 * by the delegation path inside a single process.
 */
export const MASTRA_INHERITED_MEMORY_KEY = 'mastra__inheritedMemory';

/**
 * Tracks which auth mode was used for the current request.
 * Set to 'studio' when studio auth was used, 'server' when server auth was used.
 * Used to determine which RBAC/FGA provider to use for permission checks.
 */
export const MASTRA_AUTH_MODE_KEY = 'mastra__authMode';

export type MastraAuthMode = 'studio' | 'server';

export const MASTRA_CLIENT_TYPE_HEADER = 'x-mastra-client-type';

/**
 * Browser-facing host, set by a trusted proxy whose own `X-Forwarded-Host` does
 * not survive the hop to the app. Railway's gateway, for example, overwrites
 * `X-Forwarded-Host` with its internal domain, so an edge in front of it has no
 * other way to tell the app which hostname the user actually typed.
 *
 * Read by `getPublicOrigin()` ahead of `X-Forwarded-Host`. Carries the same
 * trust assumption as the other forwarded headers: meaningful only behind a
 * proxy that sets it, and it must be stripped from untrusted client requests.
 */
export const MASTRA_PUBLIC_HOST_HEADER = 'x-mastra-public-host';

export const MASTRA_STUDIO_CLIENT_TYPE = 'studio';

/**
 * RequestContext keys only trusted server code may set. Request bodies and query
 * params can never supply them.
 */
export const RESERVED_REQUEST_CONTEXT_KEYS = [
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_THREAD_ID_KEY,
  // Agent scopes decide memory identity and what the agent acts as; only
  // server middleware may set them.
  MASTRA_SCOPES_KEY,
  MASTRA_KNOWLEDGE_PRINCIPALS_KEY,
  MASTRA_USER_KEY,
  MASTRA_NORMALIZED_USER_KEY,
  MASTRA_USER_PERMISSIONS_KEY,
  MASTRA_USER_ROLES_KEY,
  MASTRA_AUTH_TOKEN_KEY,
  MASTRA_IS_STUDIO_KEY,
  MASTRA_AUTH_MODE_KEY,
  // Delegation stores a live memory instance here. A body-supplied value would
  // be handed to the agent as its memory and throw on the first memory call.
  MASTRA_INHERITED_MEMORY_KEY,
  // Factory stores the authoritative per-caller OM settings result here before
  // model-driven memory processors run. Client input must not spoof that result.
  'mastra__factoryMemorySettings',
  // A resumed or recovered durable run names the spans its steps end here. A
  // body-supplied value would make a run end spans the client chose.
  'mastra__durableSegments',
  // Only the server may bind a durable run to a controller session.
  'mastra__controllerRunBinding',
  // A durable run carries ModelSelectionProcessor's decision here. A
  // body-supplied value, sent on resume, would pick the run's model.
  'mastra__modelSelection',
  // Tenant scope must be established server-side, never self-asserted by a
  // client. The trusted-actor FGA gate keys off `organizationId`, so a
  // body-supplied value must not be merged into the request context.
  'organizationId',
] as const;

const RESERVED_CONTEXT_KEYS: ReadonlySet<string> = new Set(RESERVED_REQUEST_CONTEXT_KEYS);

export function isReservedRequestContextKey(key: string): boolean {
  return RESERVED_CONTEXT_KEYS.has(key);
}

export function isStudioClientTypeHeader(value: string | undefined): boolean {
  return value?.toLowerCase() === MASTRA_STUDIO_CLIENT_TYPE;
}

export const WORKSPACE_TOOLS_PREFIX = 'mastra_workspace' as const;

export const WORKSPACE_TOOLS = {
  FILESYSTEM: {
    READ_FILE: `${WORKSPACE_TOOLS_PREFIX}_read_file` as const,
    WRITE_FILE: `${WORKSPACE_TOOLS_PREFIX}_write_file` as const,
    EDIT_FILE: `${WORKSPACE_TOOLS_PREFIX}_edit_file` as const,
    LIST_FILES: `${WORKSPACE_TOOLS_PREFIX}_list_files` as const,
    DELETE: `${WORKSPACE_TOOLS_PREFIX}_delete` as const,
    FILE_STAT: `${WORKSPACE_TOOLS_PREFIX}_file_stat` as const,
    MKDIR: `${WORKSPACE_TOOLS_PREFIX}_mkdir` as const,
    GREP: `${WORKSPACE_TOOLS_PREFIX}_grep` as const,
  },
  SANDBOX: {
    EXECUTE_COMMAND: `${WORKSPACE_TOOLS_PREFIX}_execute_command` as const,
  },
  SEARCH: {
    SEARCH: `${WORKSPACE_TOOLS_PREFIX}_search` as const,
    INDEX: `${WORKSPACE_TOOLS_PREFIX}_index` as const,
  },
} as const;

export type WorkspaceToolName =
  | (typeof WORKSPACE_TOOLS.FILESYSTEM)[keyof typeof WORKSPACE_TOOLS.FILESYSTEM]
  | (typeof WORKSPACE_TOOLS.SEARCH)[keyof typeof WORKSPACE_TOOLS.SEARCH]
  | (typeof WORKSPACE_TOOLS.SANDBOX)[keyof typeof WORKSPACE_TOOLS.SANDBOX];

/**
 * A tool config value that may be a static boolean or a dynamic function.
 * Inlined from @mastra/core/workspace for compatibility.
 *
 * Uses `(...args: any[]) => any` for the function branch so it stays
 * assignable from all core context variants (ToolConfigContext,
 * ToolConfigWithArgsContext) without importing them.
 */

type DynamicToolConfigValue = boolean | ((...args: any[]) => any);

/**
 * Configuration for a single workspace tool.
 */
export interface WorkspaceToolConfig {
  enabled?: DynamicToolConfigValue;
  requireApproval?: DynamicToolConfigValue;
  requireReadBeforeWrite?: DynamicToolConfigValue;
}

/**
 * Configuration for workspace tools.
 */
export type WorkspaceToolsConfig = {
  enabled?: DynamicToolConfigValue;
  requireApproval?: DynamicToolConfigValue;
} & Partial<Record<WorkspaceToolName, WorkspaceToolConfig>>;

/**
 * Safely resolve a dynamic config value (boolean or async function) to a boolean.
 * Falls back to `safeDefault` when no context is available or the function throws.
 */
async function resolveDynamicValue(
  value: DynamicToolConfigValue | undefined,
  context: { workspace: object; requestContext: Record<string, unknown> } | undefined,
  safeDefault: boolean,
): Promise<boolean> {
  if (value === undefined) return safeDefault;
  if (typeof value === 'boolean') return value;
  if (!context) return safeDefault;
  try {
    return await value(context);
  } catch (error) {
    console.warn('[Workspace Tools] Dynamic config function threw, using safe default:', error);
    return safeDefault;
  }
}

/**
 * Resolve the effective configuration for a workspace tool.
 * Inlined from @mastra/core/workspace for compatibility.
 *
 * Dynamic function values are resolved by calling them with the provided
 * workspace and requestContext. If a function throws, safe defaults are used
 * (enabled → false, requireApproval → true, requireReadBeforeWrite → true).
 */
export async function resolveToolConfig(
  toolsConfig: WorkspaceToolsConfig | undefined,
  toolName: WorkspaceToolName,
  context?: { workspace: object; requestContext: Record<string, unknown> },
): Promise<{ enabled: boolean; requireApproval: boolean; requireReadBeforeWrite?: boolean }> {
  let enabled: DynamicToolConfigValue = true;
  let requireApproval: DynamicToolConfigValue = false;
  let requireReadBeforeWrite: DynamicToolConfigValue | undefined;

  if (toolsConfig) {
    if (toolsConfig.enabled !== undefined) {
      enabled = toolsConfig.enabled;
    }
    if (toolsConfig.requireApproval !== undefined) {
      requireApproval = toolsConfig.requireApproval;
    }

    const perToolConfig = toolsConfig[toolName];
    if (perToolConfig) {
      if (perToolConfig.enabled !== undefined) {
        enabled = perToolConfig.enabled;
      }
      if (perToolConfig.requireApproval !== undefined) {
        requireApproval = perToolConfig.requireApproval;
      }
      if (perToolConfig.requireReadBeforeWrite !== undefined) {
        requireReadBeforeWrite = perToolConfig.requireReadBeforeWrite;
      }
    }
  }

  return {
    enabled: await resolveDynamicValue(enabled, context, false),
    requireApproval: await resolveDynamicValue(requireApproval, context, true),
    requireReadBeforeWrite:
      requireReadBeforeWrite !== undefined
        ? await resolveDynamicValue(requireReadBeforeWrite, context, true)
        : undefined,
  };
}
