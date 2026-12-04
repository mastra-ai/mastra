/**
 * MCP manager — orchestrates MCP server connections using MCPClient directly.
 * Created once at startup, provides tools from connected MCP servers.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  MCPClient,
  MCPServerSettledResult,
  MastraMCPServerDefinition,
  OAuthClientInformation,
  OAuthStorage,
} from '@mastra/mcp';
import { DEFAULT_CONFIG_DIR } from '../constants.js';
import { getAppDataDir } from '../utils/project.js';
import {
  DEFAULT_OAUTH_REDIRECT_URL,
  MASTRA_CODE_CLIENT_METADATA_URL,
  loadMcpConfig,
  getProjectMcpPath,
  getGlobalMcpPath,
  getClaudeSettingsPath,
  resolveOAuthRedirectUrl,
} from './config.js';
import type { ExternalMcpDiscoveryOptions } from './config.js';
import {
  loadGlobalDisableState,
  loadProjectServerOverrides,
  saveGlobalDisableState,
  saveProjectServerOverrides,
} from './state.js';
import type { McpProjectServerOverride } from './state.js';
import type {
  McpConfig,
  McpHttpOAuthConfig,
  McpHttpServerConfig,
  McpServerConfig,
  McpServerStatus,
  McpSkippedServer,
} from './types.js';

const MASTRACODE_MCP_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
/** How long a server gets to connect and list its tools before it is reported as failed. */
const DEFAULT_MCP_DISCOVERY_TIMEOUT_MS = 60_000;

/** Summary of MCP initialization result. */
export interface McpInitResult {
  connected: McpServerStatus[];
  failed: McpServerStatus[];
  skipped: McpSkippedServer[];
  totalTools: number;
}

/** Public interface for the MCP manager returned by createMcpManager(). */
export interface McpManager {
  /** Connect to all configured MCP servers and collect their tools. */
  init(): Promise<void>;
  /** Start init in the background. Returns a promise that resolves with status when done. */
  initInBackground(): Promise<McpInitResult>;
  /** Disconnect all servers, reload config from disk, reconnect. */
  reload(): Promise<void>;
  /** Reconnect a single server by name. Returns updated status. */
  reconnectServer(name: string): Promise<McpServerStatus>;
  /**
   * Run the OAuth authorization-code flow for an HTTP server, then reconnect it.
   * Servers without an `oauth` config are provisioned with a zero-config default
   * that identifies Mastra Code by its Client ID Metadata Document. The
   * authorization URL is surfaced through
   * `onAuthorizationUrl` for the caller to open in a browser.
   *
   * Resolves with the resulting {@link McpServerStatus}: a connected status on
   * success, or a status carrying an `error` message on failure (including
   * cancellation) — it does not reject. Inspect the returned status rather than
   * relying on a thrown error.
   */
  authenticateServer(
    name: string,
    options?: { onAuthorizationUrl?: (url: string) => void; timeoutMs?: number },
  ): Promise<McpServerStatus>;
  /**
   * Cancel a pending {@link authenticateServer} flow for a server (e.g. the
   * user closed the browser without completing consent). The pending
   * authenticate call rejects and the server returns to the `needsAuth` state
   * so it can be retried. Returns `true` if a flow was cancelled.
   */
  cancelServerAuthentication(name: string): Promise<boolean>;
  /**
   * Disable or enable a single server by name. The change is persisted (in
   * mastracode's app data, not the user's config files) and survives restarts.
   * With `global: true`, this changes the default for every project. Otherwise
   * it records an explicit project override, which can override a global
   * per-server disable. The global all-MCP kill switch remains absolute.
   * Connections are rebuilt, so other servers reconnect — same behavior as
   * {@link reload}. Returns the server's resulting status.
   */
  setServerDisabled(name: string, disabled: boolean, options?: { global?: boolean }): Promise<McpServerStatus>;
  /** Clear a server's explicit project override so it inherits the global default. */
  inheritServer(name: string): Promise<McpServerStatus>;
  /**
   * Disable or enable all servers at once. Project scope records an explicit
   * override for every currently configured server. Global scope sets/clears a
   * persisted all-MCP kill switch (and, when enabling, also clears globally
   * disabled server names). Persisted like {@link setServerDisabled}.
   */
  setAllDisabled(disabled: boolean, options?: { global?: boolean }): Promise<void>;
  /** Clear every explicit project override so all servers inherit global defaults. */
  inheritAllServers(): Promise<void>;
  /** Names of configured servers that are currently disabled (any scope). */
  getDisabledServers(): string[];
  /** Whether all MCP is disabled globally (across every project). */
  isAllDisabledGlobally(): boolean;
  /** Disconnect from all MCP servers and clean up. */
  disconnect(): Promise<void>;
  /** Get all tools from connected MCP servers (namespaced as serverName_toolName). */
  getTools(): Record<string, any>;
  /** Check if any MCP servers are configured (or skipped). */
  hasServers(): boolean;
  /** Get status of all servers. */
  getServerStatuses(): McpServerStatus[];
  /** Get servers that were skipped during config loading. */
  getSkippedServers(): McpSkippedServer[];
  /** Get config file paths for display. */
  getConfigPaths(): { project: string; global: string; claude: string };
  /** Get the merged config. */
  getConfig(): McpConfig;
  /** Get captured stderr logs for a server. */
  getServerLogs(name: string): string[];
}

function getTransport(cfg: McpServerConfig): 'stdio' | 'http' {
  return 'url' in cfg ? 'http' : 'stdio';
}

class FileOAuthStorage implements OAuthStorage {
  constructor(private filePath: string) {}

  get(key: string): string | undefined {
    return this.read()[key];
  }

  set(key: string, value: string): void {
    const data = this.read();
    data[key] = value;
    this.write(data);
  }

  delete(key: string): void {
    const data = this.read();
    delete data[key];
    this.write(data);
  }

  private read(): Record<string, string> {
    if (!existsSync(this.filePath)) return {};
    try {
      return JSON.parse(readFileSync(this.filePath, 'utf-8')) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private write(data: Record<string, string>): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const tmpPath = `${this.filePath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpPath, this.filePath);
  }
}

/**
 * Zero-config OAuth defaults for servers with a bare `url` entry. The client
 * identifies itself by Mastra Code's Client ID Metadata Document URL, so no
 * `clientId` is needed.
 */
const DEFAULT_OAUTH_CONFIG: McpHttpOAuthConfig = { redirectUrl: DEFAULT_OAUTH_REDIRECT_URL };

function taskDefs(cfg: McpServerConfig): Pick<MastraMCPServerDefinition, 'tasks'> {
  return cfg.tasks ? { tasks: cfg.tasks } : {};
}

/**
 * Mastra Code has no UI for answering MCP task input requests. Given a `suspend`, the MCP client
 * suspends a tool call whose task needs input, and nothing in Mastra Code resumes it, so the run
 * would hang. Without one, the call fails with `MCP_CLIENT_TOOL_TASK_INPUT_UNHANDLED` instead.
 * An `inputRequests` handler is not used for this: setting one also advertises elicitation
 * support, so servers would ask for input on ordinary calls and only ever get declines.
 */
function withoutTaskInputSuspend(tool: any): any {
  const execute = tool?.execute;
  if (typeof execute !== 'function') return tool;
  tool.execute = (input: unknown, context?: any) => {
    if (!context) return execute.call(tool, input, context);
    const { agent, workflow } = context;
    return execute.call(tool, input, {
      ...context,
      ...(agent ? { agent: { ...agent, suspend: undefined } } : {}),
      ...(workflow ? { workflow: { ...workflow, suspend: undefined } } : {}),
    });
  };
  return tool;
}

function getOAuthStoragePath(projectDir: string, name: string, cfg: McpHttpServerConfig): string {
  // The fingerprint always uses the resolved redirect URL so a bare `url`
  // entry keeps the same token file before and after zero-config provisioning.
  const key = JSON.stringify({
    projectDir,
    name,
    url: cfg.url,
    redirectUrl: resolveOAuthRedirectUrl(cfg.oauth),
    clientId: cfg.oauth?.clientId,
    scopes: cfg.oauth?.scopes ?? [],
  });
  return join(getAppDataDir(), 'mcp-oauth', `${getStorageKeyFingerprint(key)}.json`);
}

function getStorageKeyFingerprint(value: string): string {
  let fingerprint = 0xcbf29ce484222325n;
  for (let i = 0; i < value.length; i += 1) {
    fingerprint ^= BigInt(value.charCodeAt(i));
    fingerprint = BigInt.asUintN(64, fingerprint * 0x100000001b3n);
  }
  return fingerprint.toString(16).padStart(16, '0');
}

type McpModule = typeof import('@mastra/mcp');
let mcpModule: McpModule | undefined;

/** `@mastra/mcp` and the MCP SDK (~12 MB) load with the first server that connects, not with every session. */
async function loadMcpModule(): Promise<McpModule> {
  mcpModule ??= await import('@mastra/mcp');
  return mcpModule;
}

/** For code that only runs once a client exists, so the module is already loaded. */
function loadedMcpModule(): McpModule {
  if (!mcpModule) throw new Error('@mastra/mcp is not loaded yet');
  return mcpModule;
}

/**
 * Create an MCP manager that wraps MCPClient with config-file discovery
 * and per-server status tracking.
 */
export function createMcpManager(
  projectDir: string,
  configDirName = DEFAULT_CONFIG_DIR,
  extraServers?: Record<string, McpServerConfig>,
  externalDiscovery?: ExternalMcpDiscoveryOptions,
  options?: { discoveryTimeoutMs?: number; registerProcessHooks?: boolean },
): McpManager {
  const discoveryTimeoutMs = options?.discoveryTimeoutMs ?? DEFAULT_MCP_DISCOVERY_TIMEOUT_MS;
  /** Merge programmatic servers into a base config (highest priority). */
  const applyExtraServers = (base: McpConfig): McpConfig => {
    if (!extraServers || Object.keys(extraServers).length === 0) return base;
    return { ...base, mcpServers: { ...base.mcpServers, ...extraServers } };
  };

  let config = applyExtraServers(loadMcpConfig(projectDir, configDirName, externalDiscovery));
  let projectServerOverrides = new Map<string, McpProjectServerOverride>(
    Object.entries(loadProjectServerOverrides(projectDir)),
  );
  let globalDisableState = loadGlobalDisableState();
  let globallyDisabledServers = new Set(globalDisableState.disabledServers);

  /** Whether a server is disabled after applying the kill switch, project override, and global default. */
  const isDisabled = (name: string): boolean => {
    if (globalDisableState.allDisabled) return true;
    const projectOverride = projectServerOverrides.get(name);
    if (projectOverride) return projectOverride === 'disabled';
    return globallyDisabledServers.has(name);
  };

  /** Which scope currently disables a server. The global kill switch remains absolute. */
  const disabledScopeOf = (name: string): 'project' | 'global' | undefined => {
    if (globalDisableState.allDisabled) return 'global';
    const projectOverride = projectServerOverrides.get(name);
    if (projectOverride === 'disabled') return 'project';
    if (!projectOverride && globallyDisabledServers.has(name)) return 'global';
    return undefined;
  };
  let client: MCPClient | null = null;
  let serverDefs: Record<string, MastraMCPServerDefinition> = {};
  let tools: Record<string, any> = {};
  let serverStatuses = new Map<string, McpServerStatus>();
  let stderrLogs = new Map<string, string[]>();
  let initialized = false;

  /**
   * The latest connect attempt per server. A discovery result is only applied while its
   * attempt is still the latest and its client is still the live one, so a slow or late
   * result never overwrites a newer reconnect, a reload, or a server being disabled.
   */
  let connectAttempts = new Map<string, object>();
  const isCurrent = (name: string, attempt: object, attemptClient: MCPClient): boolean =>
    connectAttempts.get(name) === attempt && client === attemptClient;

  /** Per-server handlers that receive the OAuth authorization URL during authenticateServer(). */
  const authUrlHandlers = new Map<string, (url: string) => void>();

  /**
   * Servers with an OAuth authorization flow currently in flight. Owned by the
   * manager (not the TUI) so the state survives a `/mcp` selector being closed
   * and reopened — the reopened selector reads it back off the server status and
   * can still offer "Cancel authentication".
   */
  const authenticatingServers = new Set<string>();

  /**
   * Servers whose in-flight authentication was cancelled by the caller. Set by
   * cancelServerAuthentication() so the resolving authenticateServer() call can
   * mark its failed status as a deliberate cancel rather than a genuine failure.
   * This lives on the manager (not the TUI selector) so the signal survives the
   * selector being closed and reopened mid-flow.
   */
  const cancelledAuthServers = new Set<string>();

  /** Overlay manager-owned state onto a status snapshot. */
  const withManagerState = (status: McpServerStatus): McpServerStatus => ({
    ...status,
    ...(authenticatingServers.has(status.name) ? { authenticating: true } : {}),
    ...(projectServerOverrides.has(status.name) ? { projectOverride: projectServerOverrides.get(status.name) } : {}),
    globalDefault: globallyDisabledServers.has(status.name) ? 'disabled' : 'enabled',
    globalKillSwitch: globalDisableState.allDisabled,
  });

  const MAX_STDERR_LINES = 200;
  /** Streams already being buffered, so capturing a server again never doubles its lines. */
  const capturedStderr = new WeakSet<object>();

  /** Hook into a server's stderr stream and buffer its output. */
  function captureStderr(serverName: string): void {
    if (!client || typeof client.getServerStderr !== 'function') return;
    const stream = client.getServerStderr(serverName);
    if (!stream || capturedStderr.has(stream)) return;
    capturedStderr.add(stream);

    let buffer = '';
    const lines = stderrLogs.get(serverName) ?? [];
    stderrLogs.set(serverName, lines);

    stream.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      const parts = buffer.split('\n');
      // Last element is incomplete line (or empty if ended with \n)
      buffer = parts.pop()!;
      for (const line of parts) {
        if (line.trim()) {
          lines.push(line);
          if (lines.length > MAX_STDERR_LINES) {
            lines.shift();
          }
        }
      }
    });

    stream.on('end', () => {
      if (buffer.trim()) {
        lines.push(buffer);
        if (lines.length > MAX_STDERR_LINES) {
          lines.shift();
        }
      }
    });
  }

  function createOAuthProvider(name: string, cfg: McpHttpServerConfig) {
    // Bare `url` entries get no eager provider — auth is provisioned lazily
    // when the user authenticates — unless a previous session already stored
    // OAuth state for this server, in which case the provider is needed to
    // attach the persisted tokens on connect.
    const oauth =
      cfg.oauth ?? (existsSync(getOAuthStoragePath(projectDir, name, cfg)) ? DEFAULT_OAUTH_CONFIG : undefined);
    if (!oauth) return undefined;

    // redirectUrl is optional in the user-supplied config; resolve the stable
    // default (or the `callbackPort` shorthand, for programmatically registered
    // servers that bypass config parsing) so provider metadata always carries
    // a concrete URL.
    const redirectUrl = resolveOAuthRedirectUrl(oauth);

    // Without a pre-registered clientId the client is identified by Mastra
    // Code's Client ID Metadata Document: the document URL is the client_id and
    // the authorization server fetches it, so nothing is registered per server.
    const clientInformation = oauth.clientId
      ? ({
          client_id: oauth.clientId,
          ...(oauth.clientSecret ? { client_secret: oauth.clientSecret } : {}),
        } satisfies OAuthClientInformation)
      : undefined;
    const clientMetadataUrl = clientInformation ? undefined : MASTRA_CODE_CLIENT_METADATA_URL;

    const { MCPOAuthClientProvider } = loadedMcpModule();
    return new MCPOAuthClientProvider({
      redirectUrl,
      clientMetadata: {
        ...(clientMetadataUrl ? { client_id: clientMetadataUrl } : {}),
        redirect_uris: [redirectUrl],
        client_name: oauth.clientName ?? (clientMetadataUrl ? 'Mastra Code' : `Mastra Code MCP ${name}`),
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        ...(oauth.scopes?.length ? { scope: oauth.scopes.join(' ') } : {}),
      },
      clientInformation,
      clientMetadataUrl,
      storage: new FileOAuthStorage(getOAuthStoragePath(projectDir, name, cfg)),
      onRedirectToAuthorization: url => {
        authUrlHandlers.get(name)?.(url.toString());
      },
    });
  }

  function buildServerDefs(servers: Record<string, McpServerConfig>): Record<string, MastraMCPServerDefinition> {
    const defs: Record<string, MastraMCPServerDefinition> = {};
    for (const [name, cfg] of Object.entries(servers)) {
      if ('url' in cfg) {
        const httpCfg = cfg as McpHttpServerConfig;
        defs[name] = {
          url: new URL(httpCfg.url),
          requestInit: httpCfg.headers ? { headers: httpCfg.headers } : undefined,
          authProvider: createOAuthProvider(name, httpCfg),
          ...taskDefs(httpCfg),
        };
      } else {
        defs[name] = {
          command: cfg.command,
          args: cfg.args,
          env: cfg.env,
          ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
          stderr: 'pipe',
          ...taskDefs(cfg),
        };
      }
    }
    return defs;
  }

  /** Seed a `disabled` status for every disabled server so it stays visible. */
  function setDisabledStatuses(): void {
    for (const [name, cfg] of Object.entries(config.mcpServers ?? {})) {
      const scope = disabledScopeOf(name);
      if (!scope) continue;
      serverStatuses.set(name, {
        name,
        connected: false,
        toolCount: 0,
        toolNames: [],
        transport: getTransport(cfg),
        disabled: true,
        disabledScope: scope,
      });
    }
  }

  /** What one server's discovery produced: its tools, or why it has none. */
  type ServerOutcome = { tools: Record<string, any>; error?: undefined } | { tools?: undefined; error: string };

  const discoveryTimeoutError = () =>
    `Timed out after ${discoveryTimeoutMs / 1000}s waiting for the server to connect and list its tools`;

  function outcomeOf(result: MCPServerSettledResult<Record<string, any>>): ServerOutcome {
    if (result.error === undefined) return { tools: result.value };
    const { MCP_DISCOVERY_TIMEOUT_CODE } = loadedMcpModule();
    return { error: result.error.code === MCP_DISCOVERY_TIMEOUT_CODE ? discoveryTimeoutError() : result.error.message };
  }

  /**
   * Drop the tools a server registered earlier.
   *
   * Only the exact tool names that server reported are removed. Matching on the
   * `${name}_` prefix would also delete the tools of a server whose name starts
   * with this one, e.g. `foo` would drop `foo_bar_ping` from `foo_bar`.
   */
  function removeServerTools(name: string): void {
    for (const key of serverStatuses.get(name)?.toolNames ?? []) {
      delete tools[key];
    }
  }

  /** Replace a server's tools and status with one discovery outcome. */
  function applyServerResult(name: string, cfg: McpServerConfig, outcome: ServerOutcome): McpServerStatus {
    removeServerTools(name);

    const transport = getTransport(cfg);
    const serverTools = outcome.tools ?? {};
    const toolNames = Object.keys(serverTools).map(t => `${name}_${t}`);
    let status: McpServerStatus;
    if (outcome.error === undefined && toolNames.length > 0) {
      for (const [toolName, toolConfig] of Object.entries(serverTools)) {
        tools[`${name}_${toolName}`] = cfg.tasks ? withoutTaskInputSuspend(toolConfig) : toolConfig;
      }
      status = { name, connected: true, toolCount: toolNames.length, toolNames, transport };
    } else {
      const error = outcome.error ?? 'Failed to connect';
      status = {
        name,
        connected: false,
        toolCount: 0,
        toolNames: [],
        transport,
        error,
        ...(serverNeedsAuth(name, cfg, error) ? { needsAuth: true } : {}),
      };
    }
    serverStatuses.set(name, status);
    return status;
  }

  async function connectAndCollectTools(): Promise<void> {
    setDisabledStatuses();

    const servers = Object.fromEntries(Object.entries(config.mcpServers ?? {}).filter(([name]) => !isDisabled(name)));
    if (Object.keys(servers).length === 0) {
      return;
    }

    // Pre-populate statuses as "connecting" so callers can see in-progress state
    const serverNames = Object.keys(servers);
    for (const name of serverNames) {
      serverStatuses.set(name, {
        name,
        connected: false,
        connecting: true,
        toolCount: 0,
        toolNames: [],
        transport: getTransport(servers[name]!),
      });
    }

    const { MCPClient } = await loadMcpModule();
    serverDefs = buildServerDefs(servers);
    const attemptClient = new MCPClient({
      id: 'mastra-code-mcp',
      servers: serverDefs,
      timeout: MASTRACODE_MCP_TIMEOUT_MS,
      registerProcessHooks: options?.registerProcessHooks ?? true,
    });
    client = attemptClient;

    const attempts = new Map(serverNames.map(name => [name, {}]));
    for (const [name, attempt] of attempts) connectAttempts.set(name, attempt);

    const record = (name: string, outcome: ServerOutcome): boolean => {
      if (!isCurrent(name, attempts.get(name)!, attemptClient)) return false;
      captureStderr(name);
      applyServerResult(name, servers[name]!, outcome);
      return true;
    };

    // Each server reports as soon as it settles, so one stalled server cannot hold
    // back the status and tools of the others.
    const timedOut: string[] = [];
    try {
      await attemptClient.listToolsetsWithErrors({
        perServerTimeoutMs: discoveryTimeoutMs,
        onServerSettled: (name, result) => {
          if (!attempts.has(name)) return;
          if (result.error?.code === loadedMcpModule().MCP_DISCOVERY_TIMEOUT_CODE) timedOut.push(name);
          record(name, outcomeOf(result));
        },
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      for (const name of serverNames) {
        if (serverStatuses.get(name)?.connecting) record(name, { error: errMsg });
      }
    }
    for (const name of serverNames) {
      if (serverStatuses.get(name)?.connecting) record(name, { error: 'Failed to connect' });
    }

    // A timed-out server's connect keeps running (a cold `npx` install can take a
    // while). Discover those servers again without a cap so they still connect once ready.
    if (timedOut.length > 0) {
      void attemptClient
        .listToolsetsWithErrors({
          serverNames: timedOut,
          onServerSettled: (name, result) => record(name, outcomeOf(result)),
        })
        .catch(() => {});
    }
  }

  /**
   * Whether a failed HTTP server is blocked on OAuth authorization.
   *
   * Provider-backed servers report the exact state tracked by `@mastra/mcp`.
   * Bare `url` entries carry no provider until the user authenticates, so the
   * signal is a 401 in the connect error — surfaced either as the status text
   * or as the RFC 6750 `invalid_token` bearer error code in the response body.
   */
  function serverNeedsAuth(name: string, cfg: McpServerConfig, error?: string): boolean {
    if (getTransport(cfg) !== 'http') return false;
    if (client?.getServerAuthState?.(name) === 'needs-auth') return true;
    if (serverDefs[name]?.authProvider) return false;
    return error !== undefined && /\b401\b|unauthorized|invalid_token/i.test(error);
  }

  /**
   * Runs a single-server connect action (reconnect or authenticate), then
   * refreshes that server's tools and status from the client.
   *
   * With `deadlineMs`, the whole operation shares one deadline: the server is
   * reported as failed when it passes, and its result is still applied if it
   * arrives later. A call that a newer reconnect, reload, or disable replaced
   * leaves the stored status alone and returns a copy of it.
   */
  async function connectSingleServer(
    name: string,
    cfg: McpServerConfig,
    connect: (client: MCPClient) => Promise<unknown>,
    deadlineMs?: number,
  ): Promise<McpServerStatus> {
    const attemptClient = client!;
    const attempt = {};
    connectAttempts.set(name, attempt);

    // Remove old tools for this server
    removeServerTools(name);

    // Clear old logs and mark as connecting
    stderrLogs.delete(name);
    serverStatuses.set(name, {
      name,
      connected: false,
      connecting: true,
      toolCount: 0,
      toolNames: [],
      transport: getTransport(cfg),
    });

    const work = (async (): Promise<ServerOutcome> => {
      await connect(attemptClient);
      if (isCurrent(name, attempt, attemptClient)) captureStderr(name);

      let outcome: ServerOutcome = { error: 'Failed to connect' };
      await attemptClient.listToolsetsWithErrors({
        serverNames: [name],
        onServerSettled: (_, result) => {
          outcome = outcomeOf(result);
        },
      });
      return outcome;
    })().catch((error): ServerOutcome => ({ error: error instanceof Error ? error.message : String(error) }));

    const record = (outcome: ServerOutcome): McpServerStatus | undefined =>
      isCurrent(name, attempt, attemptClient) ? applyServerResult(name, cfg, outcome) : undefined;
    const superseded = (): McpServerStatus => ({
      ...(serverStatuses.get(name) ?? {
        name,
        connected: false,
        toolCount: 0,
        toolNames: [],
        transport: getTransport(cfg),
        error: 'Superseded by a newer connection attempt',
      }),
    });

    if (deadlineMs === undefined) {
      return record(await work) ?? superseded();
    }

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), deadlineMs);
      timer.unref?.();
    });
    const first = await Promise.race([work, deadline]);
    clearTimeout(timer);
    if (first !== 'timeout') {
      return record(first) ?? superseded();
    }
    void work.then(record);
    return record({ error: discoveryTimeoutError() }) ?? superseded();
  }

  async function disconnect(): Promise<void> {
    connectAttempts = new Map();
    if (client) {
      const closing = client;
      client = null;
      try {
        await closing.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
  }

  /** Tear down all connections and reconnect every enabled server. */
  async function rebuildConnections(): Promise<void> {
    await disconnect();
    tools = {};
    serverStatuses = new Map();
    stderrLogs = new Map();
    initialized = false;
    await connectAndCollectTools();
    initialized = true;
  }

  function disabledStatus(name: string): McpServerStatus {
    const cfg = config.mcpServers?.[name];
    return {
      name,
      connected: false,
      toolCount: 0,
      toolNames: [],
      transport: cfg ? getTransport(cfg) : 'stdio',
      disabled: true,
      disabledScope: disabledScopeOf(name),
    };
  }

  // Read-merge-write persistence: re-read the persisted state and apply this
  // operation's delta on top, then adopt the merged result in memory. This
  // way a concurrent mastracode process's changes (e.g. another window
  // flipping the global kill switch) are never clobbered by this manager's
  // construction-time snapshot.
  function persistProjectDelta(mutate: (overrides: Map<string, McpProjectServerOverride>) => void): void {
    const fresh = new Map<string, McpProjectServerOverride>(Object.entries(loadProjectServerOverrides(projectDir)));
    mutate(fresh);
    projectServerOverrides = fresh;
    saveProjectServerOverrides(projectDir, Object.fromEntries(fresh));
  }

  function persistGlobalDelta(mutate: (state: { allDisabled: boolean; disabledServers: Set<string> }) => void): void {
    const onDisk = loadGlobalDisableState();
    const fresh = { allDisabled: onDisk.allDisabled, disabledServers: new Set(onDisk.disabledServers) };
    mutate(fresh);
    globallyDisabledServers = fresh.disabledServers;
    globalDisableState = { allDisabled: fresh.allDisabled, disabledServers: Array.from(fresh.disabledServers) };
    saveGlobalDisableState(globalDisableState);
  }

  return {
    async init() {
      if (initialized) return;
      await connectAndCollectTools();
      initialized = true;
    },

    async initInBackground(): Promise<McpInitResult> {
      await this.init();
      const statuses = Array.from(serverStatuses.values(), withManagerState);
      const connected = statuses.filter(s => s.connected);
      const failed = statuses.filter(s => !s.connected && !s.disabled);
      return {
        connected,
        failed,
        skipped: [...(config.skippedServers ?? [])],
        totalTools: connected.reduce((sum, s) => sum + s.toolCount, 0),
      };
    },

    async reload() {
      config = applyExtraServers(loadMcpConfig(projectDir, configDirName, externalDiscovery));
      projectServerOverrides = new Map(Object.entries(loadProjectServerOverrides(projectDir)));
      globalDisableState = loadGlobalDisableState();
      globallyDisabledServers = new Set(globalDisableState.disabledServers);
      await rebuildConnections();
    },

    async setServerDisabled(name: string, disabled: boolean, options?: { global?: boolean }): Promise<McpServerStatus> {
      if (!config.mcpServers?.[name]) {
        return {
          name,
          connected: false,
          toolCount: 0,
          toolNames: [],
          transport: 'stdio',
          error: `Server "${name}" not found in config`,
        };
      }

      const wasEffectivelyDisabled = isDisabled(name);

      if (options?.global) {
        persistGlobalDelta(state => {
          if (disabled) {
            state.disabledServers.add(name);
          } else {
            state.disabledServers.delete(name);
          }
        });
      } else {
        persistProjectDelta(overrides => {
          overrides.set(name, disabled ? 'disabled' : 'enabled');
        });
      }

      // Only rebuild connections when the server's effective state actually
      // flipped. State changes that only alter an inherited default or an
      // override beneath the global kill switch leave connections alone.
      if (isDisabled(name) !== wasEffectivelyDisabled) {
        await rebuildConnections();
        return withManagerState(serverStatuses.get(name) ?? disabledStatus(name));
      }
      return withManagerState(
        isDisabled(name) ? disabledStatus(name) : (serverStatuses.get(name) ?? disabledStatus(name)),
      );
    },

    async inheritServer(name: string): Promise<McpServerStatus> {
      if (!config.mcpServers?.[name]) {
        return {
          name,
          connected: false,
          toolCount: 0,
          toolNames: [],
          transport: 'stdio',
          error: `Server "${name}" not found in config`,
        };
      }

      const wasEffectivelyDisabled = isDisabled(name);
      persistProjectDelta(overrides => {
        overrides.delete(name);
      });
      if (isDisabled(name) !== wasEffectivelyDisabled) {
        await rebuildConnections();
      }
      return withManagerState(
        isDisabled(name) ? disabledStatus(name) : (serverStatuses.get(name) ?? disabledStatus(name)),
      );
    },

    async setAllDisabled(disabled: boolean, options?: { global?: boolean }): Promise<void> {
      const configuredNames = Object.keys(config.mcpServers ?? {});
      const effectiveBefore = configuredNames.filter(name => isDisabled(name)).join(',');
      if (options?.global) {
        persistGlobalDelta(state => {
          state.allDisabled = disabled;
          if (!disabled) {
            // Enabling globally also clears globally disabled server names so
            // "/mcp enable all --global" fully restores global defaults.
            state.disabledServers.clear();
          }
        });
      } else {
        persistProjectDelta(overrides => {
          for (const name of configuredNames) {
            overrides.set(name, disabled ? 'disabled' : 'enabled');
          }
        });
      }
      const effectiveAfter = configuredNames.filter(name => isDisabled(name)).join(',');
      if (effectiveAfter !== effectiveBefore) {
        await rebuildConnections();
      }
    },

    async inheritAllServers(): Promise<void> {
      const configuredNames = Object.keys(config.mcpServers ?? {});
      const effectiveBefore = configuredNames.filter(name => isDisabled(name)).join(',');
      persistProjectDelta(overrides => {
        overrides.clear();
      });
      const effectiveAfter = configuredNames.filter(name => isDisabled(name)).join(',');
      if (effectiveAfter !== effectiveBefore) {
        await rebuildConnections();
      }
    },

    getDisabledServers() {
      return Object.keys(config.mcpServers ?? {})
        .filter(name => isDisabled(name))
        .sort();
    },

    isAllDisabledGlobally() {
      return globalDisableState.allDisabled;
    },

    async reconnectServer(name: string): Promise<McpServerStatus> {
      if (isDisabled(name)) {
        return { ...disabledStatus(name), error: `Server "${name}" is disabled — enable it first` };
      }
      const cfg = config.mcpServers?.[name];
      if (!cfg) {
        return {
          name,
          connected: false,
          toolCount: 0,
          toolNames: [],
          transport: 'stdio',
          error: `Server "${name}" not found in config`,
        };
      }

      if (!client) {
        return {
          name,
          connected: false,
          toolCount: 0,
          toolNames: [],
          transport: getTransport(cfg),
          error: 'MCP client not initialized',
        };
      }

      // Use MCPClient's per-server reconnect, bounded by the same discovery timeout as startup
      return connectSingleServer(name, cfg, c => c.reconnectServer(name), discoveryTimeoutMs);
    },

    async authenticateServer(
      name: string,
      options?: { onAuthorizationUrl?: (url: string) => void; timeoutMs?: number },
    ): Promise<McpServerStatus> {
      const cfg = config.mcpServers?.[name];
      if (!cfg) {
        return {
          name,
          connected: false,
          toolCount: 0,
          toolNames: [],
          transport: 'stdio',
          error: `Server "${name}" not found in config`,
        };
      }

      if (isDisabled(name)) {
        return { ...disabledStatus(name), error: `Server "${name}" is disabled — enable it first` };
      }

      if (!client) {
        return {
          name,
          connected: false,
          toolCount: 0,
          toolNames: [],
          transport: getTransport(cfg),
          error: 'MCP client not initialized',
        };
      }

      if (getTransport(cfg) !== 'http') {
        return {
          name,
          connected: false,
          toolCount: 0,
          toolNames: [],
          transport: 'stdio',
          error: `Server "${name}" uses stdio transport, which does not support OAuth`,
        };
      }

      // Zero-config provisioning: a bare `url` entry gets a provider with the
      // default redirect URL the first time the user authenticates. The Client
      // ID Metadata Document takes care of the client identity.
      //
      // NOTE: `serverDefs[name]` is the same object reference the MCPClient was
      // constructed with, and connectHttp reads `authProvider` live off it at
      // connect time, so mutating it here reaches the already-created client.
      // If MCPClient ever defensively copies its server config, zero-config auth
      // would need an explicit "set this server's provider" API instead.
      const def = serverDefs[name];
      if (def?.url && !def.authProvider) {
        def.authProvider = createOAuthProvider(name, { ...(cfg as McpHttpServerConfig), oauth: DEFAULT_OAUTH_CONFIG });
      }

      // Reject a concurrent second attempt for the same server. authUrlHandlers
      // has a single slot per server, so a second call with an onAuthorizationUrl
      // would overwrite the first caller's handler (which then never sees the
      // URL) and its finally would delete the handler out from under the other
      // in-flight call. Gate on authenticatingServers rather than authUrlHandlers
      // so callers without a URL handler are caught too. The underlying
      // client.authenticate already coalesces same-server calls into one flow.
      if (authenticatingServers.has(name)) {
        const current = serverStatuses.get(name);
        return {
          name,
          connected: current?.connected ?? false,
          connecting: current?.connecting,
          needsAuth: current?.needsAuth,
          toolCount: current?.toolCount ?? 0,
          toolNames: current?.toolNames ?? [],
          transport: current?.transport ?? getTransport(cfg),
          error: `Authentication for "${name}" is already in progress`,
        };
      }

      if (options?.onAuthorizationUrl) {
        authUrlHandlers.set(name, options.onAuthorizationUrl);
      }
      authenticatingServers.add(name);
      cancelledAuthServers.delete(name);
      try {
        const result = await connectSingleServer(name, cfg, c =>
          c.authenticate(name, options?.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs }),
        );
        // A newer reconnect, reload, or disable replaced this attempt; leave its status alone.
        if (serverStatuses.get(name) !== result) return result;
        // A cancelled flow resolves with a failed status; mark it so callers can
        // distinguish a deliberate cancel from a genuine authentication failure.
        // Write the marker back to the durable status map (not just the returned
        // value) so a selector reopened after cancellation still sees it.
        const finalStatus =
          cancelledAuthServers.has(name) && !result.connected ? { ...result, cancelled: true } : result;
        serverStatuses.set(name, finalStatus);
        return finalStatus;
      } finally {
        authUrlHandlers.delete(name);
        authenticatingServers.delete(name);
        cancelledAuthServers.delete(name);
      }
    },

    async cancelServerAuthentication(name: string): Promise<boolean> {
      if (!client) {
        return false;
      }
      // Record the intent before aborting so the resolving authenticateServer()
      // call can tag its failed status as cancelled rather than failed.
      cancelledAuthServers.add(name);
      const cancelled = await client.cancelAuthentication(name);
      if (!cancelled) {
        cancelledAuthServers.delete(name);
      }
      return cancelled;
    },

    disconnect,

    getTools() {
      // Servers settle in any order; return tools in config order so the model sees a stable tool list.
      const ordered: Record<string, any> = {};
      for (const name of Object.keys(config.mcpServers ?? {})) {
        for (const key of serverStatuses.get(name)?.toolNames ?? []) {
          if (key in tools) ordered[key] = tools[key];
        }
      }
      return ordered;
    },

    hasServers() {
      const hasConfigured = config.mcpServers !== undefined && Object.keys(config.mcpServers).length > 0;
      const hasSkipped = config.skippedServers !== undefined && config.skippedServers.length > 0;
      return hasConfigured || hasSkipped;
    },

    getServerStatuses() {
      return Array.from(serverStatuses.values(), withManagerState);
    },

    getSkippedServers() {
      return [...(config.skippedServers ?? [])];
    },

    getConfigPaths() {
      return {
        project: getProjectMcpPath(projectDir, configDirName),
        global: getGlobalMcpPath(configDirName),
        claude: getClaudeSettingsPath(projectDir),
      };
    },

    getConfig() {
      return config;
    },

    getServerLogs(name: string) {
      return [...(stderrLogs.get(name) ?? [])];
    },
  };
}
