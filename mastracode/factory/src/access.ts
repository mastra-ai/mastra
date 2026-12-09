/**
 * What a signed-in caller may do in the Factory:
 * - `read`: look.
 * - `write`: also work in it — start sessions, move cards, answer approvals,
 *   change their own settings.
 * - `admin`: also change the Factory's settings (the project, its environment,
 *   sandboxes and source control, intake routes, boards, shared models and
 *   integration settings).
 * `null` means the caller may not use the Factory at all.
 *
 * A Platform API key gets what its scope grants, up to what the person who made
 * it may do now: `factory:read` reads; `factory:write` writes, and an admin's
 * is a master key that also administers. A key whose scope grants neither, or
 * that has no scope, is refused.
 *
 * A person gets what their role in the org they act in allows: `viewer` reads,
 * `admin` and `owner` administer, any other role writes. When the sign-in
 * reports roles but none for this org (a failed lookup, an org it didn't
 * report), they're refused rather than guessed at. A sign-in that never reports
 * roles (a custom auth provider) writes, and the provider decides who's an admin.
 */
export type FactoryAccess = 'read' | 'write' | 'admin';

/** The parts of a signed-in caller that decide their access. */
export interface FactoryAccessSubject {
  /** The caller's roles in the org they act in (for a key, its owner's); absent when they aren't known. */
  roles?: string[];
  /** Whether the sign-in reports roles, so an absent role means it couldn't tell. */
  rolesReported?: boolean;
  /** The permissions a Platform API key's scope grants (empty when it has none); absent for people. */
  apiKeyPermissions?: string[];
}

const ADMIN_ROLES = new Set(['admin', 'owner']);

export function factoryAccess(subject: FactoryAccessSubject): FactoryAccess | null {
  const key = subject.apiKeyPermissions;
  if (key) {
    // A key can't do more than the person who made it: `factory:write`
    // administers for an admin, and only reads for a viewer.
    const owner = subject.roles ?? [];
    if (grantsAny(key, ['factory:write'])) {
      if (owner.some(role => ADMIN_ROLES.has(role))) return 'admin';
      return owner.length && owner.every(role => role === 'viewer') ? 'read' : 'write';
    }
    if (grantsAny(key, ['factory:read'])) return 'read';
    return null;
  }
  const roles = subject.roles;
  if (!roles?.length) return subject.rolesReported ? null : 'write';
  if (roles.every(role => role === 'viewer')) return 'read';
  if (roles.some(role => ADMIN_ROLES.has(role))) return 'admin';
  return 'write';
}

/** Whether `access` lets a caller act as one of `needed`. */
export function allows(access: FactoryAccess | null, needed: FactoryAccess): boolean {
  if (!access) return false;
  const rank = { read: 0, write: 1, admin: 2 } as const;
  return rank[access] >= rank[needed];
}

/** Platform scopes allow `*` and `resource:*` wildcards. */
function grantsAny(granted: string[], wanted: string[]): boolean {
  return granted.some(grant =>
    wanted.some(
      permission =>
        grant === '*' || grant === permission || (grant.endsWith(':*') && permission.startsWith(grant.slice(0, -1))),
    ),
  );
}

/**
 * Requests that don't change shared Factory state even though they aren't
 * GETs: a person opening a session to watch it (the session guard refuses
 * read-scoped keys, which watch through the session's GET routes), a caller's
 * own attention inbox, intake dry runs and UI telemetry.
 */
const READ_ONLY_WRITES: RegExp[] = [
  /^\/api\/agent-controller\/[^/]+\/sessions$/,
  /^\/web\/factory\/projects\/[^/]+\/attention\/[^/]+\/[^/]+\/[^/]+\/(?:read|archive|restore)$/,
  /^\/web\/factory\/projects\/[^/]+\/attention\/read-all$/,
  /^\/web\/factory\/projects\/[^/]+\/intake\/dry-run$/,
  /^\/web\/telemetry\/activity$/,
];

/**
 * GETs that change shared Factory state: connecting GitHub or Linear saves the
 * org's installation or connection.
 */
const STATE_CHANGING_GETS: RegExp[] = [/^\/auth\/(?:github|linear)\//];

/**
 * The Factory's MCP endpoint (and its old URL) decides per tool, so a read-only
 * caller can still list and call the lookups. Mastra's built-in MCP server,
 * mounted there when the Factory's is off, doesn't — it's held to the method.
 */
const PER_TOOL_PATHS = new Set(['/api/mcp', '/mcp']);

export interface ReadRequestOptions {
  /** Whether the Factory serves its own, access-filtered MCP endpoint. */
  factoryMcp?: boolean;
}

/** Whether a caller with `read` access may make this request. */
export function isReadRequest(method: string, path: string, options: ReadRequestOptions = {}): boolean {
  if (STATE_CHANGING_GETS.some(pattern => pattern.test(path))) return false;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (options.factoryMcp && PER_TOOL_PATHS.has(path)) return true;
  return method === 'POST' && READ_ONLY_WRITES.some(pattern => pattern.test(path));
}

/**
 * Requests that change the Factory's own settings, refused to anyone short of
 * `admin`. Settings with an admin check of their own (intake routes, boards,
 * org-wide model keys, integration settings) are decided by their handlers.
 */
const ADMIN_REQUESTS: Array<[methods: string[], pattern: RegExp]> = [
  [['POST'], /^\/web\/factory\/projects$/],
  [['PATCH', 'DELETE'], /^\/web\/factory\/projects\/[^/]+$/],
  [['PATCH'], /^\/web\/factory\/projects\/[^/]+\/environment$/],
  [['POST'], /^\/web\/factory\/projects\/[^/]+\/environment\/build$/],
  [['PUT', 'PATCH', 'DELETE'], /^\/web\/factory\/projects\/[^/]+\/sandbox-envs\/[^/]+$/],
  [['POST'], /^\/web\/factory\/projects\/[^/]+\/source-control-connections$/],
  [['DELETE'], /^\/web\/factory\/projects\/[^/]+\/source-control-connections\/[^/]+$/],
  [['POST'], /^\/web\/factory\/projects\/[^/]+\/source-control-connections\/[^/]+\/repositories$/],
  [['PATCH', 'DELETE'], /^\/web\/factory\/projects\/[^/]+\/repositories\/[^/]+$/],
  [['POST'], /^\/web\/source-control\/projects\/[^/]+\/settings$/],
];

/** Whether only a caller with `admin` access may make this request. */
export function isAdminRequest(method: string, path: string): boolean {
  return ADMIN_REQUESTS.some(([methods, pattern]) => methods.includes(method) && pattern.test(path));
}
