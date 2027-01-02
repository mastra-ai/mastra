/**
 * Platform-deployable Mastra entry for MastraCode.
 *
 * This module is the ONE place deployment env is read. It maps today's env
 * vars onto explicit `MastraFactory` config — instances for behaviors (pubsub,
 * storage, vector), plain values for config (publicUrl, origins) — so anyone
 * reading the entry sees exactly which env var feeds which slot. The one
 * exception is the server cache, which the factory does not take: it goes
 * straight into the `new Mastra(...)` literal below.
 * Everything else (feature readiness, route/middleware assembly, controller
 * construction) lives in `MastraFactory` (`@mastra/factory`).
 *
 * `mastra build` requires the entry to export a `Mastra` instance named
 * `mastra` constructed by a literal `new Mastra(...)` in THIS file (validated
 * by the deployer's `checkConfigExport` Babel plugin) — which is why the
 * factory returns constructor args from `prepare()` instead of the instance.
 * The Mastra CLI consumes this entry everywhere: `mastra dev`, `mastra build`,
 * and `mastra deploy` all bundle this module and let the deployer generate
 * the server.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { AgentBrowser } from '@mastra/agent-browser';
import { Mastra } from '@mastra/core/mastra';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import { PgVector, PgFactoryStorage } from '@mastra/pg';
import { PlatformFactorySandbox } from '@mastra/platform-workspace';
import { E2BFactorySandbox } from '@mastra/e2b';
import { RedisServerCache } from '@mastra/redis';
import { RedisStreamsPubSub } from '@mastra/redis-streams';
import { Redis } from 'ioredis';
import { getDatabasePath } from '@mastra/code-sdk/utils/project';
import { DEFAULT_RETENTION } from '@mastra/code-sdk/utils/storage-maintenance';
import { MastraAuthWorkos } from '@mastra/auth-workos';
import {
  createDispatcherBoardEngine,
  createFactorySecretEncryption,
  LocalFactorySandbox,
  MastraFactory,
} from '@mastra/factory';
import { DiscordIntegration } from '@mastra/factory/integrations/discord/integration';
import { GithubIntegration } from '@mastra/factory/integrations/github/integration';
import { GitLabIntegration } from '@mastra/factory/integrations/gitlab/integration';
import { parseAuthorizedBotsEnv } from '@mastra/factory/integrations/github/webhook';
import { IncidentioIntegration } from '@mastra/factory/integrations/incidentio/integration';
import { JiraIntegration } from '@mastra/factory/integrations/jira/integration';
import { PlatformJiraIntegration } from '@mastra/factory/integrations/platform/jira/integration';
import { PlatformVantaIntegration } from '@mastra/factory/integrations/platform/vanta/integration';
import { LinearIntegration } from '@mastra/factory/integrations/linear/integration';
import { SlackIntegration } from '@mastra/factory/integrations/slack/integration';
import type { IMastraAuthProvider } from '@mastra/core/server';

/**
 * Parse a positive-integer env knob; anything else means "use the default".
 * Fractional values are rejected rather than floored — flooring `0.5` to `0`
 * would silently disable a capacity knob or turn an idle window into
 * immediate expiry.
 */
function positiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

function nonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return undefined;
  return parsed;
}

function decodeCredentialEncryptionKey(name: string, encodedKey: string): Buffer {
  const key = Buffer.from(encodedKey, 'base64');
  if (key.byteLength !== 32) throw new Error(`${name} must contain base64-encoded 32-byte keys.`);
  return key;
}

// Outside development and tests, missing security configuration stops the boot
// instead of falling back. Each fallback has its own explicit opt-in.
const localDevelopmentMode = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';

function credentialEncryption() {
  const encodedKey = process.env.FACTORY_CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (!encodedKey) {
    const plaintextOptIn = process.env.FACTORY_CREDENTIAL_ENCRYPTION?.trim() === 'plaintext';
    if (!localDevelopmentMode && !plaintextOptIn) {
      throw new Error(
        'FACTORY_CREDENTIAL_ENCRYPTION_KEY is required outside local development and tests. Generate a key with ' +
          '`openssl rand -base64 32`, or set FACTORY_CREDENTIAL_ENCRYPTION=plaintext to store model-provider keys, ' +
          'custom-provider API keys, and integration secrets unencrypted.',
      );
    }
    console.warn(
      '[factory] FACTORY_CREDENTIAL_ENCRYPTION_KEY is not set. Stored model-provider keys, custom-provider ' +
        'API keys, and integration secrets will be persisted as plaintext. Generate a key with ' +
        '`openssl rand -base64 32` and set FACTORY_CREDENTIAL_ENCRYPTION_KEY to encrypt them at rest.',
    );
    return undefined;
  }

  const previousKeys: Record<string, unknown> = process.env.FACTORY_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS
    ? JSON.parse(process.env.FACTORY_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS)
    : {};
  if (!previousKeys || Array.isArray(previousKeys) || typeof previousKeys !== 'object') {
    throw new Error('FACTORY_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS must be a JSON object of key ids to base64 keys.');
  }

  return createFactorySecretEncryption({
    primary: {
      id: process.env.FACTORY_CREDENTIAL_ENCRYPTION_KEY_ID?.trim() || 'v1',
      key: decodeCredentialEncryptionKey('FACTORY_CREDENTIAL_ENCRYPTION_KEY', encodedKey),
    },
    previous: Object.entries(previousKeys).map(([id, value]) => {
      if (typeof value !== 'string') {
        throw new Error('FACTORY_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS values must be base64 strings.');
      }
      return { id, key: decodeCredentialEncryptionKey('FACTORY_CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS', value) };
    }),
  });
}

// Distributed pub/sub: when `REDIS_URL` is set, events (streams, workflows,
// signals) ride Redis Streams so multiple web server processes can share one
// event bus. RedisStreamsPubSub also implements LeaseProvider, so the factory
// marks it cross-process and the controller drops its file-based thread locks
// in favor of pubsub-coordinated leases. Without `REDIS_URL` (bare local dev)
// the in-process default applies.
const redisUrl = process.env.REDIS_URL;
// Backstop TTL for idle streams: every write (publish, group creation, nack
// retry) refreshes it — reads do not — so actively written topics never
// expire. Open-ended topics (per-thread streams, feed
// topics) are never clearTopic'd, and topics whose eager cleanup was missed
// (e.g. a crashed run, or a reply landing after the requester's clearTopic)
// would otherwise stay in Redis forever.
const STREAM_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const pubsub = redisUrl ? new RedisStreamsPubSub({ url: redisUrl, streamIdleTtlMs: STREAM_IDLE_TTL_MS }) : undefined;
if (redisUrl) {
  // Redact credentials before logging (REDIS_URL may embed a password).
  let redisTarget = 'redis';
  try {
    const parsed = new URL(redisUrl);
    redisTarget = `${parsed.protocol}//${parsed.host}`;
  } catch {
    // Unparseable URL — RedisStreamsPubSub will surface the real error; keep the log generic.
  }
  console.log(`[PubSub] REDIS_URL set — event bus on Redis Streams (${redisTarget}), cross-process leases enabled.`);
}

// Server cache: each agent run keeps its numbered stream-event log and its
// ownership record here. With the Redis event bus, every process must share
// one cache, or replay from an offset, reconnects, and the observe and abort
// routes only work on the process that started the run. It gets its own
// connection because RedisStreamsPubSub must not share its client. The error
// listener keeps a Redis outage from crashing the process; ioredis reconnects
// on its own and emits an error on every failed attempt, so only the first one
// of each outage is logged. Without `REDIS_URL` Mastra keeps its in-memory default.
let cache: RedisServerCache | undefined;
if (redisUrl) {
  const cacheClient = new Redis(redisUrl);
  let cacheClientFailing = false;
  cacheClient.on('error', (error: NodeJS.ErrnoException) => {
    if (cacheClientFailing) return;
    cacheClientFailing = true;
    // Connection refusals arrive as an AggregateError with an empty message.
    console.error(`[Cache] Redis server cache connection lost: ${error.message || error.code || error.name}`);
  });
  cacheClient.on('ready', () => {
    if (!cacheClientFailing) return;
    cacheClientFailing = false;
    console.log('[Cache] Redis server cache connection restored.');
  });
  cache = new RedisServerCache({ client: cacheClient });
}

// Auth selection, ordered by how explicit the operator's intent is:
//   1. MASTRACODE_AUTH_DISABLED=1 — explicit opt-out, auth off entirely.
//   2. MASTRA_SHARED_API_URL — explicit platform deferral; identity rides the
//      shared platform API (`.env.schema` names this the highest-precedence
//      auth config), so it wins even over a configured WORKOS_* pair — but
//      loudly, because silently ignoring sign-in config is how self-hosted
//      logins end up 302-ing somewhere that rejects their redirect_uri.
//   3. WORKOS_API_KEY + WORKOS_CLIENT_ID — self-managed WorkOS sign-in. The
//      constructor reads the rest of the WORKOS_* group from env, and
//      `init()` derives the /auth/callback redirect from the deployment's
//      publicUrl when WORKOS_REDIRECT_URI is unset. `fetchMemberships` lets
//      token auth resolve the user's organization so the bootstrapped
//      personal org works without re-auth. Note MASTRA_PLATFORM_ACCESS_TOKEN /
//      MASTRA_PLATFORM_SECRET_KEY do NOT defer to the platform here: they are
//      compute/integration credentials (sandboxes, GitHub/Linear slots), not
//      identity signals — platform compute plus self-managed sign-in is a
//      supported combination.
//   4. Nothing configured — leave undefined and MastraFactory installs its
//      platform-backed default provider.
const authDisabled = process.env.MASTRACODE_AUTH_DISABLED === '1';
const workosConfigured = Boolean(process.env.WORKOS_API_KEY?.trim() && process.env.WORKOS_CLIENT_ID?.trim());
let auth: IMastraAuthProvider | null | undefined;

if (authDisabled) {
  auth = null;
} else if (process.env.MASTRA_SHARED_API_URL?.trim()) {
  if (workosConfigured) {
    console.warn(
      '[Auth] WORKOS_API_KEY/WORKOS_CLIENT_ID are set but ignored: MASTRA_SHARED_API_URL takes precedence, so sign-in defers to the platform. Unset MASTRA_SHARED_API_URL to use self-managed WorkOS auth.',
    );
  }
} else if (workosConfigured) {
  auth = new MastraAuthWorkos({ fetchMemberships: true });
}
const secretEncryption = auth === null ? undefined : credentialEncryption();

// Platform-backed integrations are installed by the factory only when Platform
// credentials are present — the same check it makes internally.
const platformCredentialsConfigured = Boolean(
  process.env.MASTRA_PLATFORM_ACCESS_TOKEN?.trim() || process.env.MASTRA_PLATFORM_SECRET_KEY?.trim(),
);

// Direct GitHub App fallback: when the platform-backed integration isn't in
// play (self-hosted / local deploys), a complete GITHUB_APP_* env group wires
// a GithubIntegration so the app still gets a real GitHub connection — Connect
// GitHub in onboarding, the repo picker, and webhooks. A partial group stays
// disabled so the status route can report exactly what's missing.
//
// This integration carries the deployment's GitHub event-rule overrides. When
// the group is absent the factory installs the Platform-backed integration
// instead, and `platform.github` (below) hands it the same overrides — only one
// of the two is ever installed.
const githubAppId = process.env.GITHUB_APP_ID?.trim();
const githubPrivateKey = process.env.GITHUB_APP_PRIVATE_KEY?.trim();
const githubClientId = process.env.GITHUB_APP_CLIENT_ID?.trim();
const githubClientSecret = process.env.GITHUB_APP_CLIENT_SECRET?.trim();
const githubAppSlug = process.env.GITHUB_APP_SLUG?.trim();
const github =
  githubAppId && githubPrivateKey && githubClientId && githubClientSecret && githubAppSlug
    ? new GithubIntegration({
        appId: githubAppId,
        privateKey: githubPrivateKey,
        clientId: githubClientId,
        clientSecret: githubClientSecret,
        slug: githubAppSlug,
        webhookSecret: process.env.GITHUB_APP_WEBHOOK_SECRET?.trim() || undefined,
        // Extra reviewer bot logins this deployment trusts to trigger
        // review/comment notifications, on top of the built-in defaults.
        authorizedBots: parseAuthorizedBotsEnv(process.env.MASTRACODE_GITHUB_AUTHORIZED_BOTS),
      })
    : undefined;

// Direct GitLab fallback for self-hosted / local deploys. GitLab Personal
// and Group Access Tokens use the same API/Git authentication; the explicit
// type records the credential's reach for diagnostics and setup guidance.
const gitlabAccessToken = process.env.GITLAB_ACCESS_TOKEN?.trim();
const gitlabAccessTokenType = process.env.GITLAB_ACCESS_TOKEN_TYPE?.trim();
const gitlab = gitlabAccessToken
  ? new GitLabIntegration({
      accessToken: gitlabAccessToken,
      ...(gitlabAccessTokenType === 'personal' || gitlabAccessTokenType === 'group'
        ? { accessTokenType: gitlabAccessTokenType }
        : {}),
      ...(process.env.GITLAB_BASE_URL?.trim() ? { baseUrl: process.env.GITLAB_BASE_URL.trim() } : {}),
      ...(process.env.GITLAB_WEBHOOK_SECRET?.trim() ? { webhookSecret: process.env.GITLAB_WEBHOOK_SECRET.trim() } : {}),
    })
  : undefined;

// Direct Linear OAuth fallback for self-hosted / local deploys. As with the
// GitHub fallback, only a complete credential group enables the integration;
// partial configuration remains available to the diagnostics routes.
const linearClientId = process.env.LINEAR_CLIENT_ID?.trim();
const linearClientSecret = process.env.LINEAR_CLIENT_SECRET?.trim();
const linear =
  linearClientId && linearClientSecret
    ? new LinearIntegration({
        clientId: linearClientId,
        clientSecret: linearClientSecret,
      })
    : undefined;

// Jira Cloud intake. A complete direct Basic-auth credential group takes
// precedence. Otherwise Platform credentials enable automatic discovery of
// visible `jira` connections. Partial direct configuration falls back
// to Platform Jira when Platform credentials are available.
const jiraBaseUrl = process.env.JIRA_BASE_URL?.trim();
const jiraApiBaseUrl = process.env.JIRA_API_BASE_URL?.trim();
const jiraEmail = process.env.JIRA_EMAIL?.trim();
const jiraApiToken = process.env.JIRA_API_TOKEN?.trim();
const jiraDirectVars = [jiraBaseUrl, jiraEmail, jiraApiToken];
if (jiraDirectVars.some(Boolean) && !jiraDirectVars.every(Boolean)) {
  // A partial group silently disables direct Jira (no /web/jira routes mount),
  // so tell the operator which knob is missing instead of showing nothing.
  console.warn(
    'Direct Jira intake is disabled: JIRA_BASE_URL, JIRA_EMAIL, and JIRA_API_TOKEN must all be set together.',
  );
}
const jira =
  jiraBaseUrl && jiraEmail && jiraApiToken
    ? new JiraIntegration({
        baseUrl: jiraBaseUrl,
        ...(jiraApiBaseUrl ? { apiBaseUrl: jiraApiBaseUrl } : {}),
        email: jiraEmail,
        apiToken: jiraApiToken,
      })
    : platformCredentialsConfigured
      ? new PlatformJiraIntegration()
      : undefined;

// Direct incident.io follow-up intake for self-hosted / local deploys. A
// single deployment-global API key wires the integration; the constructor
// throws without one, so construction is gated on the env var. When the key
// is absent, the factory installs the Platform-backed integration itself if
// Platform credentials are configured.
const incidentioApiKey = process.env.INCIDENT_IO_API_KEY?.trim();
const incidentio = incidentioApiKey ? new IncidentioIntegration({ apiKey: incidentioApiKey }) : undefined;

// Vanta vulnerability intake through Platform-managed (MastraConnect) Vanta connections.
const vanta = platformCredentialsConfigured ? new PlatformVantaIntegration() : undefined;

// Host env exposed to local sandboxes: an allow-list only, so app secrets
// (GITHUB_APP_PRIVATE_KEY, WORKOS_API_KEY, DATABASE_URL, …) never leak into
// commands run against untrusted repo checkouts. PATH is always added by the
// core LocalSandbox itself; the rest keeps git and TLS working normally.
const LOCAL_SANDBOX_ENV_KEYS = [
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
] as const;

function localSandboxEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of LOCAL_SANDBOX_ENV_KEYS) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

// One FactoryStorage backend powers agent storage, the factory app tables,
// the distributed project lock, and better-auth. `DATABASE_URL` set →
// Postgres (the paired PgVector rides the same database for recall search).
// Unset (bare local dev) → libSQL on the same local file the SDK's default
// storage resolution uses, running the FULL app surface (auth, intake,
// audit, work-items, integrations) — no features silently off.
//
// `APP_DATABASE_URL` is the deprecated legacy name — still honored as a
// fallback so existing checkouts keep working, but new setups should use
// `DATABASE_URL` (matches the platform's managed env-var sync for attached
// databases, so `mastra deploy` populates it automatically).
const databaseUrl = process.env.DATABASE_URL?.trim() || process.env.APP_DATABASE_URL?.trim() || undefined;
if (process.env.APP_DATABASE_URL?.trim() && !process.env.DATABASE_URL?.trim()) {
  console.warn(
    '[mastracode-web] APP_DATABASE_URL is deprecated — rename it to DATABASE_URL. ' +
      'The old name is honored as a fallback for now, but new deploys should use DATABASE_URL.',
  );
}
if (!databaseUrl && !localDevelopmentMode) {
  throw new Error('DATABASE_URL is required outside local development and tests.');
}

const storage = databaseUrl
  ? new PgFactoryStorage({
      id: 'mastra-code-storage',
      connectionString: databaseUrl,
      retention: DEFAULT_RETENTION,
    })
  : new LibSQLFactoryStorage({
      id: 'mastra-code-storage',
      url: `file:${getDatabasePath()}`,
      retention: DEFAULT_RETENTION,
    });
const vector = databaseUrl ? new PgVector({ id: 'mastra-code-vectors', connectionString: databaseUrl }) : undefined;

// Recall embedder for every agent's memory, e.g. mastra/openai/text-embedding-3-small. Unset → local
// fastembed on this host. Factory reads the provider's key from its usual env var and fails startup without it.
const embedder = process.env.FACTORY_EMBEDDER?.trim() || undefined;
if (embedder && !vector) {
  throw new Error('FACTORY_EMBEDDER needs DATABASE_URL: recall vectors are stored in Postgres.');
}

const slackAppToken = process.env.SLACK_APP_TOKEN?.trim();
const slackSigningSecret = process.env.SLACK_APP_SIGNING_SECRET?.trim();
const discordApplicationId = process.env.DISCORD_APPLICATION_ID?.trim();
const discordBotToken = process.env.DISCORD_BOT_TOKEN?.trim();
const discordClientSecret = process.env.DISCORD_CLIENT_SECRET?.trim();

// Deployment-stable secret for OAuth/link `state` signing. Shared by the
// factory's integration signer and the channel-account-link deep link so both
// sign/verify with the same key: webhook secret first, then the WorkOS cookie
// password, then a Slack or Discord secret so a deployment with only one of
// those still has a stable signer. Unset → per-process random secret (single-process local dev
// only).
const stateSecret =
  process.env.GITHUB_APP_WEBHOOK_SECRET ||
  process.env.WORKOS_COOKIE_PASSWORD ||
  slackSigningSecret ||
  slackAppToken ||
  discordClientSecret ||
  undefined;

// Slack channels + account linking. Socket Mode is selected when an app-level
// token is configured; otherwise Slack uses HTTP webhook mode. Repo-backed
// Slack threads come from the factory's source-control owner (GitHub) — the
// integration wires itself.
const slack =
  slackAppToken || slackSigningSecret
    ? new SlackIntegration({
        mode: slackAppToken ? 'socket' : 'webhook',
        appToken: slackAppToken,
        signingSecret: slackSigningSecret,
        botToken: process.env.SLACK_APP_BOT_TOKEN,
        clientId: process.env.SLACK_APP_CLIENT_ID?.trim(),
        clientSecret: process.env.SLACK_APP_CLIENT_SECRET?.trim(),
        // Slack requires an HTTPS redirect_uri, which locally is the tunnel
        // origin rather than the app's own public URL.
        oidcRedirectBaseUrl: process.env.MASTRACODE_CHANNELS_PUBLIC_URL ?? process.env.MASTRACODE_PUBLIC_URL,
        uiOrigin: process.env.MASTRACODE_PUBLIC_URL,
      })
    : undefined;

// Discord channels + account linking. A Factory runs one chat platform, so
// configuring this next to Slack stops the boot.
const discord =
  discordApplicationId && discordBotToken && discordClientSecret
    ? new DiscordIntegration({
        applicationId: discordApplicationId,
        botToken: discordBotToken,
        clientSecret: discordClientSecret,
      })
    : undefined;

const integrations = [
  ...(github ? [github] : []),
  ...(gitlab ? [gitlab] : []),
  ...(linear ? [linear] : []),
  ...(jira ? [jira] : []),
  ...(incidentio ? [incidentio] : []),
  ...(vanta ? [vanta] : []),
  ...(slack ? [slack] : []),
  ...(discord ? [discord] : []),
];

export const factoryConfigVersion = 'mastracode-web-v1';

const hasPlatformSandboxEnv =
  ['MASTRA_PLATFORM_ACCESS_TOKEN', 'MASTRA_PLATFORM_SECRET_KEY'].some(key => Boolean(process.env[key]?.trim())) &&
  ['MASTRA_ENVIRONMENT_ID', 'MASTRA_PROJECT_ID'].every(key => Boolean(process.env[key]?.trim()));
const useLocalSandbox = process.env.FACTORY_SANDBOX_PROVIDER?.trim() === 'local';
const e2bApiKey = process.env.E2B_API_KEY?.trim();
if (!useLocalSandbox && !hasPlatformSandboxEnv && !e2bApiKey && !localDevelopmentMode) {
  throw new Error(
    'A sandbox provider is required outside local development and tests. Set MASTRA_PLATFORM_ACCESS_TOKEN or ' +
      'MASTRA_PLATFORM_SECRET_KEY with MASTRA_PROJECT_ID and MASTRA_ENVIRONMENT_ID for Mastra platform sandboxes, ' +
      'or E2B_API_KEY for E2B. To run agent commands directly on this machine as the server user, set ' +
      'FACTORY_SANDBOX_PROVIDER=local.',
  );
}

/**
 * The host sandbox, chosen once at boot: local when forced, else the platform
 * (its client reads the MASTRA_PLATFORM_* env itself), else E2B, else local
 * (development and tests only; see the guard above).
 */
const sandbox =
  !useLocalSandbox && hasPlatformSandboxEnv
    ? new PlatformFactorySandbox()
    : !useLocalSandbox && e2bApiKey
      ? new E2BFactorySandbox({ apiKey: e2bApiKey })
      : new LocalFactorySandbox({
          root: process.env.MASTRACODE_LOCAL_SANDBOX_ROOT?.trim() || join(homedir(), '.mastracode', 'web', 'sandboxes'),
          env: localSandboxEnv(),
        });

// One headless Chromium per session thread, so sessions don't share tabs.
const browser =
  process.env.FACTORY_BROWSER?.trim() === 'local' ? new AgentBrowser({ headless: true, scope: 'thread' }) : undefined;

// Which engine moves cards between phases. Unset (or `workflow`) keeps the
// default, which gives each card a durable board run and adopts open cards on
// boot; `dispatcher` selects the deprecated dispatcher engine (it warns once).
// Switching either way keeps cards' stage, queued runs and waiting approvals;
// only the board runs' own records are set aside.
const boardEngineName = process.env.FACTORY_BOARD_ENGINE?.trim() || 'workflow';
if (boardEngineName !== 'dispatcher' && boardEngineName !== 'workflow') {
  throw new Error(`FACTORY_BOARD_ENGINE must be "dispatcher" or "workflow", got "${boardEngineName}".`);
}

export const factory = new MastraFactory({
  auth,
  secretEncryption,
  integrations,
  configVersion: factoryConfigVersion,
  // Providers every signed-in account may run on this server's own credentials,
  // e.g. `amazon-bedrock` with AWS credentials + AWS_REGION, or `google-vertex`
  // with Application Default Credentials + GOOGLE_VERTEX_PROJECT and GOOGLE_VERTEX_LOCATION.
  deploymentModelProviders: process.env.FACTORY_DEPLOYMENT_MODEL_PROVIDERS?.split(','),
  sandbox,
  browser,
  ...(boardEngineName === 'dispatcher' ? { boardEngine: createDispatcherBoardEngine } : {}),
  // Per-replica caps on concurrent Factory background dispatches, and the
  // reserve for people's replies on top of it. Unset means the dispatcher
  // default; invalid values are ignored (and a non-positive run cap too).
  dispatcher: {
    maxInFlight: positiveInt(process.env.MASTRACODE_DISPATCH_MAX_IN_FLIGHT),
    maxInteractiveInFlight: nonNegativeInt(process.env.MASTRACODE_DISPATCH_MAX_INTERACTIVE_IN_FLIGHT),
  },
  // Agent state (threads, messages, memory, OM, recall vectors) lives in the
  // single app Postgres alongside the github/app tables — one shared DB (and
  // pg pool) for all users, separated by `resourceId` scoping. Unset (bare
  // local dev) → default storage resolution applies (local libSQL file).
  storage,
  vector,
  ...(embedder ? { embedder } : {}),
  pubsub,
  platform: {
    // The deployment's own self-hosted App slug, when one is configured. It is
    // NOT Platform's identity: Platform posts as its own App, which names
    // itself. Reusing this value for that purpose left self-recognition
    // comparing against `undefined[bot]` on every Platform deployment, where
    // this is legitimately unset.
    githubAppSlug,
  },
  // Browser-facing origin. On the platform the SPA is hosted separately, so
  // this MUST be set to the public API origin.
  publicUrl: process.env.MASTRACODE_PUBLIC_URL,
  // Allowed cross-origin SPA origins (comma-separated). The SPA is served from
  // a separate static host, so credentialed requests must be explicitly allowed.
  allowedOrigins: (process.env.MASTRACODE_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean),
  // Deployment-stable secret for OAuth `state` signing (GitHub/Linear connect
  // flows). See `stateSecret` above.
  stateSecret,
});

const preparedArgs = await factory.prepare();

// Construct the server-owned Mastra HERE so the `new Mastra(...)` literal lives
// in the entry file (see module docs). `prepare()` returns the constructor args
// carrying the controller (via `agentControllers`), storage, and the assembled
// `server` config (middleware + apiRoutes + cors). Keep the worker-relevant
// properties explicit so deploy builds can statically detect the worker topology.
// `cache` comes from this file, not from `prepare()`; the deployer does not read
// it, and `undefined` keeps Mastra's in-memory default.
export const mastra = new Mastra({
  ...preparedArgs,
  storage: preparedArgs.storage,
  pubsub: preparedArgs.pubsub,
  workers: preparedArgs.workers,
  workflows: preparedArgs.workflows,
  cache,
});

// Post-construct boot: initialize the controller (which now inherits this
// instance's storage) and start its workers. Runs at module load via top-level
// await, so the deployer imports a fully-booted instance.
await factory.finalize();
