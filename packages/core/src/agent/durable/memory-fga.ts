import type { MastraFGAPermissionInput } from '../../auth/ee';
import type { CheckThreadFGAOptions } from '../../memory/thread-fga';
import { checkThreadFGA } from '../../memory/thread-fga';
import { MASTRA_SCOPES_KEY } from '../../request-context';
import type { RunRegistryEntry } from './types';

export function getDurableMemoryAuthorizationChecks(entry?: RunRegistryEntry): Map<string, Promise<void>> {
  if (!entry) return new Map();
  return (entry.memoryAuthorizationChecks ??= new Map());
}

/**
 * A run's segments can run as different callers in the same process, and a tool can narrow the run's
 * scopes before a later check, so a check is reused only for the same permission, thread, actor,
 * user, tenant and scopes. A caller that cannot be keyed is checked every time.
 */
function checkKey(options: CheckThreadFGAOptions & { permission: MastraFGAPermissionInput }): string | undefined {
  try {
    return JSON.stringify([
      options.permission,
      options.threadId,
      options.actor ?? null,
      options.user ?? null,
      options.requestContext?.get('organizationId') ?? null,
      options.requestContext?.get(MASTRA_SCOPES_KEY) ?? null,
    ]);
  } catch {
    return undefined;
  }
}

/**
 * Checks a memory permission, reusing an earlier result from this run when the cache key matches.
 * A custom FGA provider that reads request-context values outside the key can therefore get a
 * decision made under earlier values; `docs/auth/fga` documents this for provider authors.
 */
export function authorizeDurableMemory(
  checks: Map<string, Promise<void>>,
  options: CheckThreadFGAOptions & { permission: MastraFGAPermissionInput },
): Promise<void> {
  const key = checkKey(options);
  if (key === undefined) return checkThreadFGA(options);
  const existingCheck = checks.get(key);
  if (existingCheck) return existingCheck;

  const check = checkThreadFGA(options).catch(error => {
    checks.delete(key);
    throw error;
  });
  checks.set(key, check);
  return check;
}
