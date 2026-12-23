/** Registers built-in domains on fresh LibSQL storage or an isolated Postgres schema. */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ExternalWorkItemSource, WorkItemRow, WorkItemSourceRow } from '@internal/factory-contract';
import type { FactoryStorage } from '@mastra/core/storage';
import { LibSQLFactoryStorage } from '@mastra/libsql';
import type { PgFactoryStorage } from '@mastra/pg';

import { onTestFinished } from 'vitest';
import { createBoardRegistry, workItemPhaseSemantics } from '../boards/index.js';
import { workItemProviderAdapter } from '../work-items/providers/index.js';
import { AuditStorage } from './domains/audit/base.js';
import { StoredBoardsStorage } from './domains/boards/base.js';
import { ChannelIdentityStorage } from './domains/channel-identity/base.js';
import { ModelCredentialsStorage } from './domains/credentials/base.js';
import { CustomProvidersStorage } from './domains/custom-providers/base.js';
import {
  INTAKE_DATA_MIGRATIONS_SCHEMA,
  INTAKE_SOURCE_BINDINGS_SCHEMA,
  IntakeStorage,
  LEGACY_INTAKE_USER_SETTINGS_SCHEMA,
} from './domains/intake/base.js';
import { IntegrationStorage } from './domains/integrations/base.js';
import { MemorySettingsStorage } from './domains/memory-settings/base.js';
import { ModelDefaultsStorage } from './domains/model-defaults/base.js';
import { OpenRunsStorage } from './domains/open-runs/base.js';
import { FactoryProjectsStorage } from './domains/projects/base.js';
import { QueueHealthStorage } from './domains/queue-health/base.js';
import { SandboxEnvsStorage } from './domains/sandbox-envs/base.js';
import { SkillOverridesStorage } from './domains/skill-overrides/base.js';
import { SourceControlStorage } from './domains/source-control/base.js';
import { UserPreferencesStorage } from './domains/user-preferences/base.js';
import { UserProfilesStorage } from './domains/user-profiles/base.js';
import { VoiceSettingsStorage } from './domains/voice-settings/base.js';
import { WorkItemsStorage } from './domains/work-items/base.js';
import { bumpBoardVersions } from './domains/work-items/board-version.js';
import { Cards } from './domains/work-items/cards.js';
import { FACTORY_WORK_ITEM_SPLIT_STATE_SCHEMA, WORK_ITEMS_SCHEMA } from './domains/work-items/work-item-schema.js';

/** Create the pre-split card tables a 0.26 Factory left behind, as on a database being upgraded. */
export async function createLegacyCardTablesForTests(storage: FactoryStorage): Promise<void> {
  await storage.ensureCollections([WORK_ITEMS_SCHEMA, FACTORY_WORK_ITEM_SPLIT_STATE_SCHEMA]);
}

/** Create the intake tables earlier releases left behind, as on a database being upgraded. */
export async function createLegacyIntakeTablesForTests(storage: FactoryStorage): Promise<void> {
  await storage.ensureCollections([
    LEGACY_INTAKE_USER_SETTINGS_SCHEMA,
    INTAKE_SOURCE_BINDINGS_SCHEMA,
    INTAKE_DATA_MIGRATIONS_SCHEMA,
  ]);
}

/**
 * Leave cards only where a 0.26 Factory wrote them, the legacy table, and restart the work-items
 * domain so it sees them as not yet copied.
 */
export async function demoteCardsToLegacyForTests(storage: FactoryStorage, cardIds: readonly string[]): Promise<void> {
  await createLegacyCardTablesForTests(storage);
  for (const id of cardIds) {
    const legacy = await new Cards(storage.ops).findOne({ id });
    if (!legacy) throw new Error(`No card ${id} to demote`);
    const workItemId = (legacy.work_item as { id: string }).id;
    delete legacy.work_item;
    delete legacy.work_item_sources;
    delete legacy.changed_at;
    await storage.ops.insertOne('work_items', legacy);
    await storage.ops.deleteMany('factory_board_items', { id });
    await storage.ops.deleteMany('factory_work_item_sources', { work_item_id: workItemId });
    await storage.ops.deleteMany('factory_work_items', { id: workItemId });
    // The rows moved behind the domain's back; drop board lists cached with them.
    await bumpBoardVersions(storage.ops, [
      { orgId: legacy.org_id as string, factoryProjectId: legacy.factory_project_id as string },
    ]);
  }
  await storage.ops.deleteMany('factory_work_item_split_state', {});
  await storage.getDomain<WorkItemsStorage>('work-items').init();
}

/**
 * Finish every run queued so far, as a dispatcher would once they ran. A person cannot move a
 * card into a phase that starts a run while one is queued for it.
 */
export async function finishQueuedRunsForTests(workItems: WorkItemsStorage, now = new Date()): Promise<void> {
  const ownerId = `finish-${randomUUID()}`;
  const claimed = await workItems.claimDeferredDecisions({
    ownerId,
    now,
    leaseExpiresAt: new Date(now.getTime() + 60_000),
    limit: 100,
  });
  for (const decision of claimed) {
    await workItems.completeDeferredDecision(
      { id: decision.id, orgId: decision.orgId, factoryProjectId: decision.factoryProjectId, ownerId },
      now,
    );
  }
}

export function createProviderWorkItemForTests(input: {
  id: string;
  title: string;
  source: ExternalWorkItemSource | null;
  metadata: Record<string, unknown> | null;
}): WorkItemRow {
  const source = workItemProviderAdapter(input.source).toSource(input.source, input.metadata);
  const sources: WorkItemSourceRow[] = source
    ? [
        {
          ...source,
          id: `source-${input.id}`,
          workItemId: `work-${input.id}`,
          revision: 1,
          syncedAt: null,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        },
      ]
    : [];
  return {
    sources,
    title: input.title,
    provider: source?.provider ?? 'factory',
    externalId: source?.externalId ?? input.id,
    key: source ? source.key : input.id.slice(0, 8),
    url: source?.url ?? null,
    state: source?.state ?? null,
    labels: source?.labels ?? [],
    author: source?.author ?? null,
    metadata: source?.metadata ?? null,
    id: `work-${input.id}`,
    orgId: 'org-1',
    factoryProjectId: 'project-1',
    parentWorkItemId: null,
    revision: 1,
    syncedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
}

export async function isolatedPostgresSchemaForTests(connectionString: string): Promise<string> {
  const { PostgresStore } = await import('@mastra/pg');
  const admin = new PostgresStore({ id: 'factory-test-admin', connectionString, disableInit: true });
  const schema = `factory_test_${randomUUID().replaceAll('-', '')}`;
  await admin.pool.query(`CREATE SCHEMA "${schema}"`);
  const url = new URL(connectionString);
  url.searchParams.set('options', `-c search_path=${schema}`);
  onTestFinished(async () => {
    await admin.pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.close();
  });
  return url.toString();
}

/** Keep migration tests from clearing tables another Postgres test is using. */
export async function createIsolatedFactoryPostgresForTests(connectionString: string): Promise<PgFactoryStorage> {
  const { PgFactoryStorage } = await import('@mastra/pg');
  return new PgFactoryStorage({
    id: 'factory-test',
    connectionString: await isolatedPostgresSchemaForTests(connectionString),
  });
}

export async function createSharedFactoryDatabaseForTests(): Promise<{
  connect(id: string): Promise<FactoryStorageTestSeed>;
  /** A client with no domains registered, as a migrate script opens the store. */
  open(id: string): FactoryStorage;
}> {
  if (process.env.FACTORY_TEST_STORAGE_BACKEND === 'postgres') {
    const postgresUrl = process.env.FACTORY_TEST_POSTGRES_URL;
    if (!postgresUrl) throw new Error('FACTORY_TEST_POSTGRES_URL is required for the Postgres test backend.');
    const { PgFactoryStorage } = await import('@mastra/pg');
    const connectionString = await isolatedPostgresSchemaForTests(postgresUrl);
    const open = (id: string) => {
      const storage = new PgFactoryStorage({ id, connectionString });
      onTestFinished(() => storage.close());
      return storage;
    };
    return { connect: id => createFactoryStorageForTests(new PgFactoryStorage({ id, connectionString })), open };
  }
  const directory = await mkdtemp(join(tmpdir(), 'factory-test-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const url = `file:${join(directory, 'factory.db')}`;
  const open = (id: string) => {
    const storage = new LibSQLFactoryStorage({ id, url });
    onTestFinished(() => storage.close());
    return storage;
  };
  return { connect: id => createFactoryStorageForTests(new LibSQLFactoryStorage({ id, url })), open };
}

export interface FactoryStorageTestSeed<T extends FactoryStorage = FactoryStorage> {
  storage: T;
  intake: IntakeStorage;
  audit: AuditStorage;
  workItems: WorkItemsStorage;
  credentials: ModelCredentialsStorage;
  integrations: IntegrationStorage;
  projects: FactoryProjectsStorage;
  sourceControl: SourceControlStorage;
  modelDefaults: ModelDefaultsStorage;
  preferences: UserPreferencesStorage;
  memorySettings: MemorySettingsStorage;
  customProviders: CustomProvidersStorage;
  sandboxEnvs: SandboxEnvsStorage;
  queueHealth: QueueHealthStorage;
  channelIdentity: ChannelIdentityStorage;
  boards: StoredBoardsStorage;
  skillOverrides: SkillOverridesStorage;
  voiceSettings: VoiceSettingsStorage;
  openRuns: OpenRunsStorage;
  userProfiles: UserProfilesStorage;
}

/**
 * Create fresh storage with every built-in domain. Defaults to LibSQL `:memory:`;
 * `FACTORY_TEST_STORAGE_BACKEND=postgres` uses an isolated schema at `FACTORY_TEST_POSTGRES_URL`.
 * The backend closes automatically when the current test finishes.
 */
export function createFactoryStorageForTests(): Promise<FactoryStorageTestSeed>;
export function createFactoryStorageForTests<T extends FactoryStorage>(storage: T): Promise<FactoryStorageTestSeed<T>>;
export async function createFactoryStorageForTests(
  storage?: FactoryStorage,
): Promise<FactoryStorageTestSeed<FactoryStorage>> {
  if (!storage && process.env.FACTORY_TEST_STORAGE_BACKEND === 'postgres') {
    const url = process.env.FACTORY_TEST_POSTGRES_URL;
    if (!url) throw new Error('FACTORY_TEST_POSTGRES_URL is required for the Postgres test backend.');
    storage = await createIsolatedFactoryPostgresForTests(url);
  }
  storage ??= new LibSQLFactoryStorage({ id: 'factory-test', url: ':memory:' });
  const intake = storage.registerDomain(new IntakeStorage());
  const audit = storage.registerDomain(new AuditStorage());
  const workItems = storage.registerDomain(new WorkItemsStorage());
  const boardRegistry = createBoardRegistry();
  workItems.useTerminalPhasePredicate(item => workItemPhaseSemantics(boardRegistry, item)?.kind === 'terminal');
  const credentials = storage.registerDomain(new ModelCredentialsStorage());
  const integrations = storage.registerDomain(new IntegrationStorage());
  const projects = storage.registerDomain(new FactoryProjectsStorage());
  const sourceControl = storage.registerDomain(new SourceControlStorage());
  const modelDefaults = storage.registerDomain(new ModelDefaultsStorage());
  const preferences = storage.registerDomain(new UserPreferencesStorage());
  const memorySettings = storage.registerDomain(new MemorySettingsStorage());
  const customProviders = storage.registerDomain(new CustomProvidersStorage());
  const sandboxEnvs = storage.registerDomain(new SandboxEnvsStorage());
  const queueHealth = storage.registerDomain(new QueueHealthStorage());
  const channelIdentity = storage.registerDomain(new ChannelIdentityStorage());
  const boards = storage.registerDomain(new StoredBoardsStorage());
  const skillOverrides = storage.registerDomain(new SkillOverridesStorage());
  const voiceSettings = storage.registerDomain(new VoiceSettingsStorage());
  const openRuns = storage.registerDomain(new OpenRunsStorage());
  const userProfiles = storage.registerDomain(new UserProfilesStorage());
  await storage.init();
  onTestFinished(() => storage.close());
  return {
    storage,
    intake,
    audit,
    workItems,
    credentials,
    integrations,
    projects,
    sourceControl,
    modelDefaults,
    preferences,
    memorySettings,
    customProviders,
    sandboxEnvs,
    queueHealth,
    channelIdentity,
    boards,
    skillOverrides,
    voiceSettings,
    openRuns,
    userProfiles,
  };
}

/**
 * Makes a project read as one from before projects had their own intake order: its order is
 * derived from the route list.
 */
export async function asProjectWithDerivedIntakeOrder(
  storage: Pick<FactoryStorage, 'ops'>,
  scope: { orgId: string; factoryProjectId: string },
): Promise<void> {
  await storage.ops.updateMany(
    'factory_intake_route_locks',
    { org_id: scope.orgId, factory_project_id: scope.factoryProjectId },
    { intake_order: null, intake_order_origin: null },
  );
}
