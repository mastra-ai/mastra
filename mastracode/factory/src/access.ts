/**
 * What a signed-in caller may do in the Factory: look (`read`) or also change
 * things (`write`). `null` means the caller may not use the Factory at all.
 *
 * Two kinds of callers are limited:
 * - Platform API keys created with a permission scope get what the scope grants.
 *   `factory:read` / `factory:write` grant the Factory directly; `org:read` /
 *   `org:write` stand in for them, so keys scoped before the Factory had its own
 *   permissions keep matching access. A scope naming none of them gets nothing.
 * - Users whose only role in the org is `viewer` can read.
 *
 * Everyone else (members, admins, custom roles, unscoped keys) can write.
 */
export type FactoryAccess = 'read' | 'write';

/** The parts of a signed-in caller that decide their access. */
export interface FactoryAccessSubject {
  /** The caller's roles in the org they act in; absent when the provider doesn't report them. */
  roles?: string[];
  /** The permissions a scoped API key was limited to; absent for people and unscoped keys. */
  scopedPermissions?: string[];
}

const WRITE_PERMISSIONS = ['factory:write', 'org:write'];
const READ_PERMISSIONS = ['factory:read', 'org:read', ...WRITE_PERMISSIONS];

export function factoryAccess(subject: FactoryAccessSubject): FactoryAccess | null {
  const scoped = subject.scopedPermissions;
  if (scoped) {
    if (grantsAny(scoped, WRITE_PERMISSIONS)) return 'write';
    if (grantsAny(scoped, READ_PERMISSIONS)) return 'read';
    return null;
  }
  if (subject.roles?.length && subject.roles.every(role => role === 'viewer')) return 'read';
  return 'write';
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
 * GETs: opening a session to watch it, a caller's own attention inbox, intake
 * dry runs and UI telemetry.
 */
const READ_ONLY_WRITES: RegExp[] = [
  /^\/api\/agent-controller\/[^/]+\/sessions$/,
  /^\/web\/factory\/projects\/[^/]+\/attention\/[^/]+\/[^/]+\/[^/]+\/(?:read|archive|restore)$/,
  /^\/web\/factory\/projects\/[^/]+\/attention\/read-all$/,
  /^\/web\/factory\/projects\/[^/]+\/intake\/dry-run$/,
  /^\/web\/telemetry\/activity$/,
];

/**
 * The MCP endpoint (and its old URL) decides per tool, so a read-only caller
 * can still list and call the lookups.
 */
const PER_TOOL_PATHS = new Set(['/api/mcp', '/mcp']);

/** Whether a caller with `read` access may make this request. */
export function isReadRequest(method: string, path: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (PER_TOOL_PATHS.has(path)) return true;
  return method === 'POST' && READ_ONLY_WRITES.some(pattern => pattern.test(path));
}
