import path from 'node:path';
import process from 'node:process';
import * as p from '@clack/prompts';
import {
  MASTRA_PLATFORM_API_URL,
  authHeaders,
  extractApiErrorDetail,
  fetchOrgs,
  getToken,
  loadCredentials,
  platformFetch,
} from 'mastra/internal/auth';
import { x } from 'tinyexec';

import {
  type DatabaseSettings,
  type FactoryDevSettings,
  loadEnvironmentValue,
  loadSettings,
  localPostgresUrl,
  saveEnvironment,
  saveSettings,
} from './settings.js';
import { queueTokenRotation, reconcileTokenOwnership, retryPendingTokenRevocations } from './token-lifecycle.js';

interface Project {
  id: string;
  name: string;
  slug: string | null;
}

interface Environment {
  id: string;
  name: string;
  slug: string;
  type: string;
}

interface PlatformDatabase {
  id: string;
  name: string;
  kind: string;
  status: string;
}

const root = path.resolve(import.meta.dirname, '../../../..');
const webDir = path.resolve(import.meta.dirname, '../..');

async function apiJson<T>(url: string, token: string, orgId: string): Promise<T> {
  const response = await platformFetch(url, { headers: authHeaders(token, orgId) });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(extractApiErrorDetail(body) || `Platform request failed (${response.status})`);
  }
  return (await response.json()) as T;
}

async function deleteOrgApiKey(token: string, orgId: string, tokenId: string): Promise<void> {
  const response = await platformFetch(`${MASTRA_PLATFORM_API_URL}/v1/auth/tokens/${encodeURIComponent(tokenId)}`, {
    method: 'DELETE',
    headers: authHeaders(token, orgId),
  });
  if (!response.ok && response.status !== 404) {
    const body = await response.json().catch(() => ({}));
    throw new Error(extractApiErrorDetail(body) || `Failed to delete platform API key (${response.status})`);
  }
}

// What the dev server does with its key: every org route needs `org:read`, any non-GET
// (sandboxes, GitHub installation tokens) needs `org:write`, and minting a GitHub token
// also needs `integrations:write`.
const DEV_KEY_PERMISSIONS = ['org:read', 'org:write', 'integrations:write'];
// Platform's WorkOS environment only accepts permissions registered there, and
// `integrations:write` isn't yet. Without it everything but GitHub token minting works.
const DEV_KEY_FALLBACK_PERMISSIONS = ['org:read', 'org:write'];

async function mintOrgApiKey(
  token: string,
  orgId: string,
  projectName: string,
): Promise<{ id: string; secret: string }> {
  const name = `factory-dev: ${projectName}`;
  const create = (permissions: string[]) =>
    platformFetch(`${MASTRA_PLATFORM_API_URL}/v1/auth/tokens`, {
      method: 'POST',
      headers: { ...authHeaders(token, orgId), 'content-type': 'application/json' },
      body: JSON.stringify({ name, permissions }),
    });
  let response = await create(DEV_KEY_PERMISSIONS);
  if (response.status === 400) {
    const body = await response
      .clone()
      .json()
      .catch(() => ({}));
    if (extractApiErrorDetail(body)?.includes('WorkOS rejected the API key permissions')) {
      p.log.warn(
        `Platform can't mint ${DEV_KEY_PERMISSIONS.join(', ')} yet; creating the key with ` +
          `${DEV_KEY_FALLBACK_PERMISSIONS.join(', ')}. Connecting GitHub won't work until ` +
          '`integrations:write` is registered as a WorkOS Organization API key permission.',
      );
      response = await create(DEV_KEY_FALLBACK_PERMISSIONS);
    }
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const detail = extractApiErrorDetail(body) || `Failed to create platform API key (${response.status})`;
    if (response.status === 403) {
      throw new Error(
        `Your role in this organization can't create the Factory dev key (${DEV_KEY_PERMISSIONS.join(', ')}). ` +
          `Ask an organization admin for member access. Platform said: ${detail}`,
      );
    }
    throw new Error(detail);
  }
  const body = (await response.json()) as { token?: { id?: string }; secret?: string };
  if (!body.token?.id || !body.secret) throw new Error('Platform did not return the new API key.');
  return { id: body.token.id, secret: body.secret };
}

async function choose<T extends string>(
  message: string,
  options: Parameters<typeof p.select<T>>[0]['options'],
): Promise<T> {
  const result = await p.select<T>({ message, options });
  if (p.isCancel(result)) {
    p.cancel('Factory setup cancelled.');
    process.exit(0);
  }
  return result as T;
}

async function configure(): Promise<FactoryDevSettings> {
  p.intro('Factory local development setup');
  if (!process.env.MASTRA_API_TOKEN && !(await loadCredentials())) {
    p.log.info('A browser window will open so you can sign in to Mastra.');
  }
  const token = await getToken();

  const orgs = await fetchOrgs(token);
  if (orgs.length === 0) throw new Error('Your Mastra account has no accessible organizations.');
  const orgId =
    orgs.length === 1
      ? orgs[0]!.id
      : await choose(
          'Select an organization',
          orgs.map(org => ({ value: org.id, label: org.name, hint: org.id })),
        );
  const organization = orgs.find(org => org.id === orgId)!;

  const projects = await apiJson<{ projects: Project[] }>(`${MASTRA_PLATFORM_API_URL}/v1/projects`, token, orgId).then(
    result => result.projects,
  );
  if (projects.length === 0)
    throw new Error('The selected organization has no projects. Create one in Mastra Cloud first.');
  const projectId =
    projects.length === 1
      ? projects[0]!.id
      : await p.autocomplete({
          message: 'Select a project',
          placeholder: 'Type to search projects...',
          maxItems: 10,
          options: projects.map(project => ({
            value: project.id,
            label: project.name,
            hint: project.slug || project.id,
          })),
        });
  if (p.isCancel(projectId)) {
    p.cancel('Factory setup cancelled.');
    process.exit(0);
  }
  const project = projects.find(item => item.id === projectId)!;

  const environments = await apiJson<{ environments: Environment[] }>(
    `${MASTRA_PLATFORM_API_URL}/v1/projects/${encodeURIComponent(projectId)}/environments`,
    token,
    orgId,
  ).then(result => result.environments);
  if (environments.length === 0) throw new Error('The selected project has no environments.');
  const preferredEnvironment = environments.find(environment => environment.type === 'production') ?? environments[0]!;
  const environmentId =
    environments.length === 1
      ? preferredEnvironment.id
      : await choose(
          'Select a project environment',
          environments.map(environment => ({
            value: environment.id,
            label: environment.name,
            hint: environment.type,
          })),
        );
  const environment = environments.find(item => item.id === environmentId)!;

  const databaseProvider = await choose('Select a database', [
    { value: 'libsql', label: 'LibSQL', hint: 'Local file, no Docker' },
    { value: 'postgres-local', label: 'PostgreSQL', hint: 'Local Docker container' },
    { value: 'platform', label: 'Platform-managed', hint: 'Use a database attached to the selected project' },
  ] as const);

  let database: DatabaseSettings;
  if (databaseProvider === 'platform') {
    const databases = await apiJson<{ databases: PlatformDatabase[] }>(
      `${MASTRA_PLATFORM_API_URL}/v1/server/projects/${encodeURIComponent(projectId)}/databases`,
      token,
      orgId,
    ).then(result => result.databases.filter(item => item.status === 'ready' && item.kind === 'neon'));
    if (databases.length === 0) {
      throw new Error('The selected project has no ready platform-managed PostgreSQL databases.');
    }
    const databaseId = await choose(
      'Select a platform-managed database',
      databases.map(item => ({ value: item.id, label: item.name, hint: item.kind })),
    );
    database = { provider: 'platform', databaseId };
  } else {
    database = { provider: databaseProvider };
  }

  const sandboxProvider = await choose('Select a sandbox provider', [
    { value: 'local', label: 'Local', hint: 'Runs commands on this machine' },
    { value: 'platform', label: 'Platform', hint: 'Uses the selected project environment' },
  ] as const);

  const settings: FactoryDevSettings = {
    version: 1,
    auth: { source: 'mastra-cli-session' },
    organization,
    project: { id: project.id, name: project.name },
    environment: { id: environment.id, name: environment.name },
    database,
    sandbox: { provider: sandboxProvider },
  };
  await saveSettings(root, settings);
  p.outro('Saved local configuration to .factory/settings.json');
  return settings;
}

async function resolveEnvironment(settings: FactoryDevSettings): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MASTRA_ORGANIZATION_ID: settings.organization.id,
    MASTRA_PROJECT_ID: settings.project.id,
    MASTRA_ENVIRONMENT_ID: settings.environment.id,
    FACTORY_SANDBOX_PROVIDER: settings.sandbox.provider === 'local' ? 'local' : undefined,
  };

  delete env.MASTRA_PLATFORM_ACCESS_TOKEN;
  if (settings.database.provider === 'postgres-local') {
    env.DATABASE_URL = localPostgresUrl(env);
    env.REDIS_URL ||= 'redis://localhost:63799';
  } else if (settings.database.provider === 'platform') {
    const result = await apiJson<{ envVars: { name: string; value: string }[] }>(
      `${MASTRA_PLATFORM_API_URL}/v1/server/projects/${encodeURIComponent(settings.project.id)}/databases/${encodeURIComponent(settings.database.databaseId)}/connection`,
      await getToken(),
      settings.organization.id,
    );
    const databaseUrl = result.envVars.find(item => item.name === 'DATABASE_URL')?.value;
    if (!databaseUrl) throw new Error('The platform-managed database did not provide DATABASE_URL.');
    env.DATABASE_URL = databaseUrl;
  } else {
    delete env.DATABASE_URL;
    delete env.APP_DATABASE_URL;
  }
  return env;
}

async function run() {
  const existingSettings = await loadSettings(root);
  const settings = existingSettings ?? (await configure());
  if (settings.database.provider === 'postgres-local') {
    const result = await x('pnpm', ['db:up'], { nodeOptions: { cwd: webDir, stdio: 'inherit' } });
    if (result.exitCode !== 0) process.exit(result.exitCode);
  }
  const env = await resolveEnvironment(settings);
  const envFile = path.join(webDir, '.env');
  let platformSecretKey = existingSettings
    ? await loadEnvironmentValue(envFile, 'MASTRA_PLATFORM_SECRET_KEY')
    : undefined;
  const persistedTokenId = await loadEnvironmentValue(envFile, 'FACTORY_PLATFORM_TOKEN_ID');
  const persistedTokenOrganizationId = await loadEnvironmentValue(envFile, 'FACTORY_PLATFORM_TOKEN_ORGANIZATION_ID');
  const persistedOwnership =
    persistedTokenId && persistedTokenOrganizationId
      ? { tokenId: persistedTokenId, organizationId: persistedTokenOrganizationId }
      : undefined;
  if (platformSecretKey && persistedOwnership && reconcileTokenOwnership(settings, persistedOwnership)) {
    await saveSettings(root, settings);
  }
  const originalAuth = structuredClone(settings.auth);
  let createdToken: { id: string; secret: string } | undefined;
  let setupToken: string | undefined;
  if (!platformSecretKey) {
    const spinner = p.spinner();
    spinner.start('Creating organization-scoped platform API key');
    try {
      setupToken = await getToken();
      createdToken = await mintOrgApiKey(setupToken, settings.organization.id, settings.project.name);
      platformSecretKey = createdToken.secret;
      queueTokenRotation(settings, createdToken.id, settings.organization.id, persistedOwnership);
      await saveSettings(root, settings);
      spinner.stop('Platform API key created');
    } catch (error) {
      if (createdToken && setupToken) {
        try {
          await deleteOrgApiKey(setupToken, settings.organization.id, createdToken.id);
        } catch (cleanupError) {
          settings.auth = {
            ...originalAuth,
            pendingRevocations: [
              ...(originalAuth.pendingRevocations ?? []),
              { tokenId: createdToken.id, organizationId: settings.organization.id },
            ],
          };
          await saveSettings(root, settings).catch(() => undefined);
          throw new AggregateError(
            [error, cleanupError],
            'Failed to save Factory settings and revoke its platform API key.',
          );
        }
      }
      spinner.stop('Platform API key creation failed');
      throw error;
    }
  }
  env.MASTRA_PLATFORM_SECRET_KEY = platformSecretKey;
  delete env.MASTRA_PLATFORM_ACCESS_TOKEN;
  try {
    await saveEnvironment(envFile, {
      MASTRA_PLATFORM_ACCESS_TOKEN: undefined,
      MASTRA_PLATFORM_SECRET_KEY: env.MASTRA_PLATFORM_SECRET_KEY,
      FACTORY_PLATFORM_TOKEN_ID: settings.auth.tokenId,
      FACTORY_PLATFORM_TOKEN_ORGANIZATION_ID: settings.auth.tokenOrganizationId,
      MASTRA_ORGANIZATION_ID: env.MASTRA_ORGANIZATION_ID,
      MASTRA_PROJECT_ID: env.MASTRA_PROJECT_ID,
      MASTRA_ENVIRONMENT_ID: env.MASTRA_ENVIRONMENT_ID,
      FACTORY_SANDBOX_PROVIDER: env.FACTORY_SANDBOX_PROVIDER,
      DATABASE_URL: env.DATABASE_URL,
      APP_DATABASE_URL: undefined,
      REDIS_URL: settings.database.provider === 'postgres-local' ? env.REDIS_URL : undefined,
    });
  } catch (error) {
    if (createdToken && setupToken) {
      try {
        await deleteOrgApiKey(setupToken, settings.organization.id, createdToken.id);
        settings.auth = originalAuth;
      } catch (cleanupError) {
        settings.auth = {
          ...originalAuth,
          pendingRevocations: [
            ...(originalAuth.pendingRevocations ?? []),
            { tokenId: createdToken.id, organizationId: settings.organization.id },
          ],
        };
        await saveSettings(root, settings);
        throw new AggregateError(
          [error, cleanupError],
          'Failed to save Factory environment and revoke its platform API key.',
        );
      }
      await saveSettings(root, settings);
    }
    throw error;
  }

  if (settings.auth.pendingRevocations?.length) {
    try {
      setupToken ??= await getToken();
      const failures = await retryPendingTokenRevocations(
        settings,
        ownership => deleteOrgApiKey(setupToken!, ownership.organizationId, ownership.tokenId),
        () => saveSettings(root, settings),
      );
      for (const failure of failures) {
        p.log.warn(`Could not revoke a previous Factory platform API key: ${failure.message}`);
      }
    } catch (error) {
      p.log.warn(`Could not retry previous Factory platform API key revocations: ${String(error)}`);
    }
  }
  const dev = await x(
    'pnpm',
    [
      'turbo',
      'run',
      'dev',
      'dev:api',
      '--filter',
      './mastracode/factory-ui',
      '--filter',
      './packages/playground-ui',
      '--filter',
      './client-sdks/react',
      '--env-mode=loose',
    ],
    { nodeOptions: { cwd: root, stdio: 'inherit', env } },
  );
  process.exit(dev.exitCode ?? 1);
}

run().catch(error => {
  p.log.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
