/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { assertAgentIdentityLicensed } from '../../auth/ee';
import { registerApiRoute } from '../../server';
import type { ApiRoute } from '../../server/types';

/**
 * Agent auth discovery for a Mastra server:
 * - `/.well-known/oauth-protected-resource` (RFC 9728) with an `agent_auth` block
 * - RFC 8414 authorization-server metadata when Mastra describes its authorization server.
 *   A root issuer is `/.well-known/oauth-authorization-server`. An issuer with a path appends that path.
 * - `/auth.md`, the agent-readable walkthrough (https://workos.com/auth-md)
 * - `/agents/:agentId/client-metadata.json`, the OAuth Client ID Metadata Document (CIMD) for each agent
 */
export interface AgentAuthDiscoveryOptions {
  /** Public base URL of this Mastra server, e.g. `https://api.example.com`. */
  baseUrl: string;
  /** Human-readable service name used in auth.md and client metadata. */
  serviceName: string;
  /** Resource identifier tokens must be issued for. Defaults to `baseUrl`. */
  resource?: string;
  /** Authorization servers that issue tokens for this resource (e.g. your WorkOS AuthKit domain). */
  authorizationServers: string[];
  scopesSupported?: string[];
  /** Agent registration endpoints, advertised in the `agent_auth` block. */
  agentAuth?: {
    registerUri?: string;
    claimUri?: string;
    claimCompleteUri?: string;
    revocationUri?: string;
    /** e.g. `['anonymous', 'identity_assertion']`. */
    identityTypesSupported?: string[];
  };
  /**
   * Authorization server metadata to serve at `/.well-known/oauth-authorization-server`.
   * Omit when the authorization server is hosted elsewhere (agents follow `authorization_servers`).
   */
  authorizationServerMetadata?: {
    issuer: string;
    tokenEndpoint: string;
    revocationEndpoint?: string;
    jwksUri?: string;
    grantTypesSupported?: string[];
    /**
     * OAuth `response_type` values this server supports.
     * Defaults to an empty list: this metadata has no authorization endpoint.
     * The field is always advertised (RFC 8414).
     */
    responseTypesSupported?: string[];
  };
  /** Mastra agents that get a CIMD. Omit to skip client metadata documents. */
  agents?: Array<{ id: string; name?: string; redirectUris?: string[] }>;
  /** JWKS the agents sign client assertions with. Required for `private_key_jwt` CIMDs. */
  agentJwksUri?: string;
  /** Extra Markdown appended to the generated auth.md. */
  authMdNotes?: string;
}

export const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';
export const AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server';
export const AUTH_MD_PATH = '/auth.md';
/** Token-endpoint grant. Omitting `grant_types_supported` must not imply authorization-code or implicit. */
const TOKEN_ONLY_GRANT_TYPES = ['urn:ietf:params:oauth:grant-type:jwt-bearer'];

function trimSlash(url: string): string {
  // A loop, not /\/+$/: that regex is quadratic on a long run of slashes followed by more text.
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
}

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0)),
  ) as Partial<T>;
}

/**
 * RFC 8414 well-known path for an issuer.
 * A root issuer is `/.well-known/oauth-authorization-server`.
 * An issuer with a path is `/.well-known/oauth-authorization-server` plus that path.
 * Issuers that are not absolute URLs, or that include userinfo, a query, or a fragment, are rejected.
 */
export function authorizationServerMetadataPath(issuer: string): string {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw new Error('[agent-auth] authorizationServerMetadata.issuer must be an absolute URL (RFC 8414)');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      '[agent-auth] authorizationServerMetadata.issuer must not include userinfo, a query, or a fragment (RFC 8414)',
    );
  }
  const suffix = url.pathname.replace(/\/+$/, '');
  return suffix === '' ? AUTHORIZATION_SERVER_PATH : `${AUTHORIZATION_SERVER_PATH}${suffix}`;
}

function agentAuthBlock(options: AgentAuthDiscoveryOptions) {
  const a = options.agentAuth ?? {};
  return compact({
    skill: `${trimSlash(options.baseUrl)}${AUTH_MD_PATH}`,
    register_uri: a.registerUri,
    claim_uri: a.claimUri,
    claim_complete_uri: a.claimCompleteUri,
    revocation_uri: a.revocationUri,
    identity_types_supported: a.identityTypesSupported,
  });
}

/** URL of the CIMD for an agent. Use it as the agent's OAuth `client_id`. */
export function agentClientId(baseUrl: string, agentId: string): string {
  return `${trimSlash(baseUrl)}/agents/${encodeURIComponent(agentId)}/client-metadata.json`;
}

/** RFC 9728 Protected Resource Metadata with an `agent_auth` block. */
export function buildProtectedResourceMetadata(options: AgentAuthDiscoveryOptions) {
  return compact({
    resource: options.resource ?? trimSlash(options.baseUrl),
    authorization_servers: options.authorizationServers,
    scopes_supported: options.scopesSupported,
    bearer_methods_supported: ['header'],
    agent_auth: agentAuthBlock(options),
  });
}

/** RFC 8414 Authorization Server Metadata with an `agent_auth` block, or null when not configured. */
export function buildAuthorizationServerMetadata(options: AgentAuthDiscoveryOptions) {
  const as = options.authorizationServerMetadata;
  if (!as) return null;
  return {
    ...compact({
      issuer: as.issuer,
      token_endpoint: as.tokenEndpoint,
      revocation_endpoint: as.revocationEndpoint,
      jwks_uri: as.jwksUri,
      scopes_supported: options.scopesSupported,
      client_id_metadata_document_supported: true,
      agent_auth: agentAuthBlock(options),
    }),
    // Always present, including when empty. `compact` would drop an empty array.
    response_types_supported: as.responseTypesSupported ?? [],
    grant_types_supported: as.grantTypesSupported ?? [...TOKEN_ONLY_GRANT_TYPES],
  };
}

/** OAuth Client ID Metadata Document for a Mastra agent. */
export function buildClientMetadata(
  options: AgentAuthDiscoveryOptions,
  agent: { id: string; name?: string; redirectUris?: string[] },
) {
  return compact({
    client_id: agentClientId(options.baseUrl, agent.id),
    client_name: agent.name ?? agent.id,
    client_uri: trimSlash(options.baseUrl),
    redirect_uris: agent.redirectUris,
    // `client_credentials` requires an authenticated client (RFC 6749 §4.4). An unauthenticated CIMD omits it.
    grant_types: options.agentJwksUri
      ? ['client_credentials', 'urn:ietf:params:oauth:grant-type:jwt-bearer']
      : ['urn:ietf:params:oauth:grant-type:jwt-bearer'],
    token_endpoint_auth_method: options.agentJwksUri ? 'private_key_jwt' : 'none',
    jwks_uri: options.agentJwksUri,
    scope: options.scopesSupported?.join(' '),
  });
}

/** `WWW-Authenticate` header pointing agents at the protected resource metadata. */
export function agentAuthWWWAuthenticate(options: AgentAuthDiscoveryOptions): string {
  return `Bearer resource_metadata="${trimSlash(options.baseUrl)}${PROTECTED_RESOURCE_PATH}"`;
}

/** Agent-readable auth.md walkthrough. */
export function renderAuthMd(options: AgentAuthDiscoveryOptions): string {
  const base = trimSlash(options.baseUrl);
  const a = options.agentAuth ?? {};
  const lines = [
    '# auth.md',
    '',
    `You are an agent that wants to call ${options.serviceName}. Follow these steps in order.`,
    '',
    `- Resource: ${options.resource ?? base}`,
    `- Authorization servers: ${options.authorizationServers.join(', ')}`,
    '',
    '## 1. Discover metadata',
    '',
    `Unauthenticated requests return \`401\` with \`WWW-Authenticate: Bearer resource_metadata="..."\`. ` +
      `Fetch that URL, or fall back to \`${base}${PROTECTED_RESOURCE_PATH}\`.`,
    'Then fetch that authorization server’s RFC 8414 metadata and read its `agent_auth` block. ' +
      'A root issuer uses `/.well-known/oauth-authorization-server`. An issuer with a path appends that path, ' +
      'so `https://example.test/tenant` is `/.well-known/oauth-authorization-server/tenant`.',
    'The structured metadata is authoritative; this file only explains it.',
    '',
  ];

  if (a.registerUri) {
    lines.push(
      '## 2. Register',
      '',
      `\`POST ${a.registerUri}\` with a \`type\` of ${(a.identityTypesSupported ?? ['identity_assertion'])
        .map(t => `\`${t}\``)
        .join(' or ')}. For \`identity_assertion\`, send an ID-JAG from your agent provider in \`assertion\`.`,
      '',
    );
    if (a.claimUri) {
      lines.push(
        `To bind the credential to a user, \`POST ${a.claimUri}\` with their email, then submit the one-time code to \`${a.claimCompleteUri ?? `${a.claimUri}/complete`}\`.`,
        '',
      );
    }
  } else {
    lines.push(
      '## 2. Get a token',
      '',
      'Obtain an access token from one of the authorization servers above (client credentials or a JWT-bearer/ID-JAG grant). ' +
        'Use a Client ID Metadata Document URL as your `client_id`.',
      '',
    );
  }

  lines.push(
    '## 3. Call the API',
    '',
    `Send \`Authorization: Bearer <token>\`. The token audience must be \`${options.resource ?? base}\`.`,
  );
  if (options.scopesSupported?.length) {
    lines.push(`Supported scopes: ${options.scopesSupported.map(s => `\`${s}\``).join(', ')}.`);
  }
  lines.push(
    '',
    '## 4. Handle revocation',
    '',
    `A \`401\` on a previously valid token means it expired or was revoked. Refresh it, or register again.` +
      (a.revocationUri ? ` Revoke credentials you no longer need at \`${a.revocationUri}\`.` : ''),
  );
  if (options.authMdNotes) lines.push('', options.authMdNotes.trim());
  return lines.join('\n') + '\n';
}

/**
 * Public routes for agent auth discovery. Add them to `server.apiRoutes`.
 *
 * @example
 * ```typescript
 * new Mastra({
 *   server: {
 *     apiRoutes: [
 *       ...agentAuthDiscoveryRoutes({
 *         baseUrl: 'https://api.example.com',
 *         serviceName: 'Acme',
 *         authorizationServers: ['https://acme.authkit.app'],
 *         agents: [{ id: 'support' }],
 *       }),
 *     ],
 *   },
 * });
 * ```
 */
export function agentAuthDiscoveryRoutes(options: AgentAuthDiscoveryOptions): ApiRoute[] {
  assertAgentIdentityLicensed();
  const json = { 'content-type': 'application/json', 'cache-control': 'public, max-age=300' };
  const routes: ApiRoute[] = [
    registerApiRoute(PROTECTED_RESOURCE_PATH, {
      method: 'GET',
      requiresAuth: false,
      handler: () => new Response(JSON.stringify(buildProtectedResourceMetadata(options)), { headers: json }),
    }),
    registerApiRoute(AUTH_MD_PATH, {
      method: 'GET',
      requiresAuth: false,
      handler: () =>
        new Response(renderAuthMd(options), { headers: { 'content-type': 'text/markdown; charset=utf-8' } }),
    }),
  ];

  const asMetadata = buildAuthorizationServerMetadata(options);
  if (asMetadata) {
    routes.push(
      registerApiRoute(authorizationServerMetadataPath(options.authorizationServerMetadata!.issuer), {
        method: 'GET',
        requiresAuth: false,
        handler: () => new Response(JSON.stringify(asMetadata), { headers: json }),
      }),
    );
  }

  if (options.agents?.length) {
    const agents = new Map(options.agents.map(agent => [agent.id, agent]));
    routes.push(
      registerApiRoute('/agents/:agentId/client-metadata.json', {
        method: 'GET',
        requiresAuth: false,
        handler: c => {
          const agent = agents.get(c.req.param('agentId'));
          if (!agent) return new Response('Not found', { status: 404 });
          return new Response(JSON.stringify(buildClientMetadata(options, agent)), { headers: json });
        },
      }),
    );
  }

  return routes;
}
