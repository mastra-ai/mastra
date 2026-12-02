import type { Command } from 'commander';

import { MASTRA_PLATFORM_API_URL, authHeaders, platformFetch, throwApiError } from './client.js';
import { getToken, getCurrentOrgId } from './credentials.js';

async function resolveOrgId(): Promise<string | null> {
  return process.env.MASTRA_ORG_ID ?? (await getCurrentOrgId());
}

interface TokenInfo {
  id: string;
  name: string;
  obfuscatedValue: string;
  lastUsedAt: string | null;
  createdAt: string;
  /** Absent from Platform versions that predate token permissions. */
  permissions?: string[];
}

export async function createToken(
  token: string,
  orgId: string,
  name: string,
  requested: string[] = [],
  projects?: string[],
): Promise<{ id: string; secret: string; permissions: string[] }> {
  const permissions = [
    ...new Set(
      requested
        .flatMap(value => value.split(','))
        .map(value => value.trim())
        .filter(Boolean),
    ),
  ];
  if (permissions.length === 0) {
    throw new Error(
      'Explicit permissions are required. Pass --permissions <permission,...>, for example: --permissions agents:read',
    );
  }
  if (projects && projects.length === 0) {
    throw new Error('Explicit project IDs are required when using --projects.');
  }
  const resp = await platformFetch(`${MASTRA_PLATFORM_API_URL}/v1/auth/tokens`, {
    method: 'POST',
    headers: {
      ...authHeaders(token, orgId),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name, permissions, ...(projects ? { projects } : {}) }),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throwApiError('Failed to create token', resp.status, text);
  }

  const data = (await resp.json()) as { token: TokenInfo; secret: string };
  const granted = data.token.permissions ?? [];
  // A Platform that predates token permissions ignores the field and mints a
  // plain key; revoke it and fail rather than hand back a key that will 403 later.
  const missing = permissions.filter(p => !granted.includes(p));
  let problem: string | undefined;
  if (missing.length > 0) {
    problem = `Token ${data.token.id} was created without ${missing.join(', ')}; this Platform may not support token permissions yet.`;
  } else if (projects) {
    try {
      // Verify the issued secret directly: session refresh must never substitute
      // the creator's credential for the key whose restrictions are being checked.
      const verification = await fetch(`${MASTRA_PLATFORM_API_URL}/v1/auth/verify`, {
        headers: { ...authHeaders(data.secret, orgId), 'x-mastra-auth-capabilities': 'scoped-api-keys-v1' },
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      });
      if (!verification.ok) throw new Error('Verification failed');
      const verified: unknown = await verification.json();
      if (
        !verified ||
        typeof verified !== 'object' ||
        !('authType' in verified) ||
        verified.authType !== 'api-key' ||
        !('organizationId' in verified) ||
        verified.organizationId !== orgId ||
        !('apiKey' in verified) ||
        !verified.apiKey ||
        typeof verified.apiKey !== 'object' ||
        !('id' in verified.apiKey) ||
        verified.apiKey.id !== data.token.id ||
        !('scope' in verified.apiKey) ||
        !verified.apiKey.scope ||
        typeof verified.apiKey.scope !== 'object' ||
        !('projects' in verified.apiKey.scope)
      ) {
        throw new Error('Unproven key identity or scope');
      }
      const issuedProjects: unknown = verified.apiKey.scope.projects;
      const requestedProjects = new Set(projects);
      if (
        !Array.isArray(issuedProjects) ||
        !issuedProjects.every(project => typeof project === 'string' && requestedProjects.has(project)) ||
        new Set(issuedProjects).size !== requestedProjects.size
      ) {
        throw new Error('Project scope mismatch');
      }
    } catch {
      // Do not include verifier errors or response bodies: they may contain the secret.
      problem = `Token ${data.token.id} project scope could not be verified. No secret has been returned.`;
    }
  }
  if (problem) {
    try {
      await revokeToken(token, orgId, data.token.id);
    } catch (err) {
      const reason = projects ? 'cleanup request failed' : err instanceof Error ? err.message : String(err);
      throw new Error(
        `${problem} Revoking it also failed (${reason}). Revoke it with: mastra auth tokens revoke ${data.token.id}`,
      );
    }
    throw new Error(`${problem} It has been revoked.`);
  }
  return { id: data.token.id, secret: data.secret, permissions: granted };
}

export function configureTokenCreateCommand(command: Command<[string]>) {
  const collect = (value: string, previous: string[] = []) => [
    ...previous,
    ...value
      .split(',')
      .map(item => item.trim())
      .filter(Boolean),
  ];
  return command
    .description('Create a new API token with explicit permissions')
    .option('--permissions <permissions>', 'required permissions to grant, comma-separated (repeatable)', collect, [])
    .option('--permission <permission>', 'alias for --permissions (repeatable)', collect, [])
    .option('--projects <projects>', 'restrict access to these project IDs, comma-separated (repeatable)', collect);
}

export async function createTokenAction(
  name: string,
  options: { permissions?: string[]; permission?: string[]; projects?: string[] } = {},
) {
  const permissions = [...(options.permissions ?? []), ...(options.permission ?? [])];
  if (!permissions.length) {
    throw new Error(
      'Explicit permissions are required. Pass --permissions <permission,...>, for example: --permissions agents:read',
    );
  }
  const token = await getToken();
  const orgId = await resolveOrgId();
  if (!orgId) throw new Error('No organization selected. Run: mastra auth orgs switch');

  const result = await createToken(token, orgId, name, permissions, options.projects);

  console.info('\nToken created successfully!\n');
  console.info(`  Name:    ${name}`);
  console.info(`  ID:      ${result.id}`);
  if (result.permissions.length > 0) {
    console.info(`  Permissions: ${result.permissions.join(', ')}`);
  }
  console.info('');
  console.info(`  Secret:  ${result.secret}`);
  console.info('');
  console.info('  Save this secret — it will not be shown again.');
  console.info('  Set it as MASTRA_API_TOKEN in your CI environment.\n');
}

export async function listTokensAction() {
  const token = await getToken();
  const orgId = await resolveOrgId();
  if (!orgId) throw new Error('No organization selected. Run: mastra auth orgs switch');

  const resp = await platformFetch(`${MASTRA_PLATFORM_API_URL}/v1/auth/tokens`, {
    headers: authHeaders(token, orgId),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throwApiError('Failed to list tokens', resp.status, text);
  }

  const data = (await resp.json()) as { tokens: TokenInfo[] };

  if (data.tokens.length === 0) {
    console.info('\nNo tokens found.\n');
    return;
  }

  console.info('\nTokens:\n');
  for (const t of data.tokens) {
    const lastUsed = t.lastUsedAt ? new Date(t.lastUsedAt).toLocaleDateString() : 'never';
    console.info(`  ${t.name}`);
    console.info(`    ID: ${t.id}  Key: ${t.obfuscatedValue}  Last used: ${lastUsed}`);
    if (t.permissions?.length) {
      console.info(`    Permissions: ${t.permissions.join(', ')}`);
    }
  }
  console.info('');
}

export async function revokeToken(token: string, orgId: string, tokenId: string): Promise<void> {
  const resp = await platformFetch(`${MASTRA_PLATFORM_API_URL}/v1/auth/tokens/${encodeURIComponent(tokenId)}`, {
    method: 'DELETE',
    headers: authHeaders(token, orgId),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throwApiError('Failed to revoke token', resp.status, text);
  }
}

export async function revokeTokenAction(tokenId: string) {
  const token = await getToken();
  const orgId = await resolveOrgId();
  if (!orgId) throw new Error('No organization selected. Run: mastra auth orgs switch');

  await revokeToken(token, orgId, tokenId);

  console.info(`\nToken ${tokenId} revoked.\n`);
}
