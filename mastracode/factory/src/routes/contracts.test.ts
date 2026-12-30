import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  buildFactoryApiCliArtifact,
  extractSchemaProperties,
  factorySchemaToJsonSchema,
  generateFactoryApiCliRouteMetadata,
  inferFactoryResponseShape,
} from '../../scripts/generate-api-cli-route-metadata.js';
import { buildAttentionRoutes } from './attention.js';
import { buildAutomationRunRoutes } from './automation-runs.js';
import { BoardRoutes } from './boards.js';
import { ConfigRoutes } from './config.js';
import {
  attentionQuerySchema,
  createProjectBodySchema,
  createWorkItemBodySchema,
  decisionQuerySchema,
  FACTORY_ROUTE_CONTRACTS,
  sessionRowsQuerySchema,
  transitionBodySchema,
  updateProjectBodySchema,
} from './contracts.js';
import { IntakeRouteRoutes } from './intake-routes.js';
import { IntakeRoutes } from './intake.js';
import { ProjectRoutes } from './projects.js';
import { SandboxEnvRoutes } from './sandbox-envs.js';
import { SkillRoutes } from './skills.js';
import { buildSourceControlSessionRoutes } from './source-control-sessions.js';
import { buildToolCatalogRoute } from './tool-catalog.js';
import { WorkItemRoutes } from './work-items.js';

const projectId = '11111111-1111-4111-8111-111111111111';
const decisionId = '22222222-2222-4222-8222-222222222222';

function registeredFactoryRoutes() {
  const projects = new ProjectRoutes({
    auth: {},
    projects: {},
    sourceControl: {},
  } as never).routes();
  const workItems = {
    approveDeferredDecision: async () => null,
    dismissDeferredDecision: async () => null,
  };
  const work = new WorkItemRoutes({
    auth: {},
    audit: {},
    projects: {},
    workItems,
    queueHealth: {},
    liveSessions: {},
    projectSessions: async () => [],
    activeRuns: () => [],
  } as never).routes();
  const attention = buildAttentionRoutes({
    workItems: workItems as never,
    liveSessions: {} as never,
    resolveProject: async () => ({}) as never,
  });
  const automationRuns = buildAutomationRunRoutes({
    auth: {},
    audit: {},
    projects: {},
    workItems,
    configVersion: 'test',
  } as never);
  const boards = new BoardRoutes({
    auth: {},
    audit: {},
    projects: {},
    workItems,
    storage: {},
    boards: {},
  } as never).routes();
  const skills = new SkillRoutes({ auth: {}, controllerId: 'code', controller: {}, overrides: {} } as never).routes();
  const intakeRoutes = new IntakeRouteRoutes({
    auth: {},
    audit: {},
    projects: {},
    storage: {},
    boards: {},
  } as never).routes();
  const sandboxEnvs = new SandboxEnvRoutes({
    auth: {},
    projects: {},
    sandboxEnvs: {},
    writable: true,
  } as never).routes();
  const sessions = buildSourceControlSessionRoutes({ auth: {}, sourceControls: [] } as never);
  const toolCatalog = buildToolCatalogRoute({} as never, { builtins: () => [] });
  // Config routes serve the caller's model defaults, providers and models.
  const modelDefaults = new ConfigRoutes({ auth: {}, controller: {} } as never).routes();
  return [
    ...projects,
    ...work,
    ...attention,
    ...automationRuns,
    ...boards,
    ...skills,
    ...intakeRoutes,
    ...sandboxEnvs,
    ...sessions,
    toolCatalog,
    ...modelDefaults,
    ...new IntakeRoutes({ auth: {} } as never).routes(),
  ];
}

describe('Factory route contracts', () => {
  it('matches every in-scope registered method and path', () => {
    const registered = new Set(registeredFactoryRoutes().map(route => `${route.method} ${route.path}`));
    for (const contract of Object.values(FACTORY_ROUTE_CONTRACTS)) {
      expect(registered, `${contract.method} ${contract.path}`).toContain(`${contract.method} ${contract.path}`);
    }
  });

  it('preserves normalized project and work-item request behavior', () => {
    expect(createProjectBodySchema.parse({ name: ' Factory ', description: '  ' })).toEqual({
      name: 'Factory',
      description: null,
    });
    expect(
      createProjectBodySchema.parse({ name: 'Factory', defaultModelId: ' anthropic/claude-opus-5.5 ' }),
    ).toMatchObject({ defaultModelId: 'anthropic/claude-opus-5.5' });
    expect(createProjectBodySchema.safeParse({ name: 'Factory', defaultModelId: 'sonnet 5.5' }).success).toBe(false);
    expect(updateProjectBodySchema.safeParse({}).success).toBe(false);
    for (const cleared of ['  ', null]) {
      expect(updateProjectBodySchema.safeParse({ defaultModelId: cleared }).success).toBe(false);
    }
    expect(updateProjectBodySchema.parse({ reviewTestChecksEnabled: true })).toEqual({ reviewTestChecksEnabled: true });
    expect(updateProjectBodySchema.parse({ defaultModelId: ' anthropic/claude-opus-5.5 ' })).toEqual({
      defaultModelId: 'anthropic/claude-opus-5.5',
    });
    const tooLong = `openai/${'x'.repeat(250)}`;
    expect(updateProjectBodySchema.safeParse({ defaultModelId: tooLong }).success).toBe(false);
    for (const notAnId of ['sonnet 5.5', 'claude-opus-5.5', '/claude-opus-5.5', 'anthropic/']) {
      expect(updateProjectBodySchema.safeParse({ defaultModelId: notAnId }).success, notAnId).toBe(false);
    }
    expect(updateProjectBodySchema.parse({ defaultModelId: 'acme/Llama 3 70B' })).toEqual({
      defaultModelId: 'acme/Llama 3 70B',
    });
    const pack = (models: string[], name = ' Build ', id = 'build') => ({
      id,
      name,
      models: models.map(modelId => ({ modelId, thinkingLevel: 'medium' })),
    });
    expect(
      updateProjectBodySchema.parse({
        modelPacks: [pack([' anthropic/claude-opus-5.5 ', 'openrouter/anthropic/claude-opus-5.5'])],
        defaultModelPackId: 'build',
      }),
    ).toEqual({
      modelPackSet: {
        modelPacks: [
          {
            id: 'build',
            name: 'Build',
            models: [
              { modelId: 'anthropic/claude-opus-5.5', thinkingLevel: 'medium' },
              { modelId: 'openrouter/anthropic/claude-opus-5.5', thinkingLevel: 'medium' },
            ],
          },
        ],
        defaultModelPackId: 'build',
      },
    });
    const rejectedPackSets = {
      'a pack without a default id': { modelPacks: [pack(['openai/gpt-5.6-sol'])] },
      'a default id without packs': { defaultModelPackId: 'build' },
      'a default id that is not a pack': { modelPacks: [pack(['openai/gpt-5.6-sol'])], defaultModelPackId: 'other' },
      'a default id with no packs': { modelPacks: [], defaultModelPackId: 'build' },
      'a model listed twice': {
        modelPacks: [pack(['openai/gpt-5.6-sol', ' openai/gpt-5.6-sol'])],
        defaultModelPackId: 'build',
      },
      'a model that is not provider/model': { modelPacks: [pack(['claude-opus-5.5'])], defaultModelPackId: 'build' },
      'an empty pack': { modelPacks: [pack([])], defaultModelPackId: 'build' },
      'five models': {
        modelPacks: [pack(['openai/m1', 'openai/m2', 'openai/m3', 'openai/m4', 'openai/m5'])],
        defaultModelPackId: 'build',
      },
      'a blank name': { modelPacks: [pack(['openai/gpt-5.6-sol'], '  ')], defaultModelPackId: 'build' },
      'a bad id': { modelPacks: [pack(['openai/gpt-5.6-sol'], 'Build', 'has space')], defaultModelPackId: 'has space' },
      'two packs with one name': {
        modelPacks: [pack(['openai/gpt-5.6-sol'], 'Build', 'a'), pack(['openai/gpt-5.6-sol'], 'build', 'b')],
        defaultModelPackId: 'a',
      },
      'nine packs': {
        modelPacks: Array.from({ length: 9 }, (_, index) => pack(['openai/gpt-5.6-sol'], `P${index}`, `p${index}`)),
        defaultModelPackId: 'p0',
      },
    };
    for (const [label, body] of Object.entries(rejectedPackSets)) {
      expect(updateProjectBodySchema.safeParse(body).success, label).toBe(false);
    }
    expect(updateProjectBodySchema.parse({ modelPacks: [], defaultModelPackId: null })).toEqual({
      modelPackSet: { modelPacks: [], defaultModelPackId: null },
    });
    expect(updateProjectBodySchema.parse({ modelScope: 'factory' })).toEqual({ modelScope: 'factory' });
    expect(updateProjectBodySchema.safeParse({ modelScope: 'org' }).success).toBe(false);
    expect(createWorkItemBodySchema.parse({ title: ' Card ', stages: ['intake'], ignored: true })).toEqual({
      title: 'Card',
      stages: ['intake'],
    });
    expect(createWorkItemBodySchema.safeParse({ title: 'Card', stages: ['intake', 'intake'] }).success).toBe(false);
  });

  it('accepts legacy card envelopes while validating normalized facts when present', () => {
    const legacy = {
      id: projectId,
      title: 'Existing card',
      externalSource: null,
      stages: ['planning'],
      metadata: { labels: ['docs'] },
      revision: 7,
      acceptedAt: '2026-10-01T01:00:00.000Z',
      autonomyArmedAt: null,
      plansPreapprovedAt: null,
    };
    const list = FACTORY_ROUTE_CONTRACTS.workItemList.responseSchema;
    const single = FACTORY_ROUTE_CONTRACTS.workItemCreate.responseSchema;
    const listed = { workItems: [legacy] };
    expect(list.parse(listed)).toEqual(listed);
    expect(single.parse({ workItem: legacy })).toEqual({ workItem: legacy });
    expect(single.safeParse({ workItem: { ...legacy, workItem: { provider: 'github' } } }).success).toBe(false);
    expect(single.safeParse({ workItem: { ...legacy, workItem: null } }).success).toBe(false);
  });

  it('accepts custom transition identifiers and rejects malformed identifiers', () => {
    const request = {
      board: 'Release-board_1',
      stage: 'Preparing-release_2',
      expectedRevision: 1,
      requestId: decisionId,
      cause: 'release-approved',
    };
    expect(transitionBodySchema.parse(request)).toEqual({
      board: request.board,
      stage: request.stage,
      expectedRevision: 1,
      ingress: { type: 'human', identity: decisionId },
      cause: request.cause,
    });
    for (const field of ['board', 'stage']) {
      expect(transitionBodySchema.safeParse({ ...request, [field]: 'a'.repeat(128) }).success).toBe(true);
      for (const value of ['', 'a'.repeat(129), ' release', 'release ', '-release', 'release/prepare', 123, null]) {
        expect(transitionBodySchema.safeParse({ ...request, [field]: value }).success, `${field}: ${value}`).toBe(
          false,
        );
      }
    }
  });

  it('normalizes deterministic decision and attention query inputs', () => {
    const decisionCursor = Buffer.from(JSON.stringify(['2030-01-01T00:00:00.000Z', decisionId])).toString('base64url');
    expect(
      decisionQuerySchema.parse({ statuses: 'proposed,invalid,proposed', before: decisionCursor, limit: '100' }),
    ).toEqual({
      statuses: ['proposed'],
      before: { createdAt: new Date('2030-01-01T00:00:00.000Z'), id: decisionId },
      limit: 50,
    });
    expect(decisionQuerySchema.safeParse({ before: 'invalid' }).success).toBe(false);

    const attentionCursor = Buffer.from(
      JSON.stringify({ 'automation-proposed': ['2030-01-02T00:00:00.000Z', decisionId] }),
    ).toString('base64url');
    const attention = attentionQuerySchema.parse({
      before: attentionCursor,
      limit: '0',
      search: '  FIND ME  ',
      kind: ['automation-proposed', 'agent-waiting'],
    });
    expect(attention).toMatchObject({
      view: 'open',
      limit: 1,
      search: 'find me',
      kind: ['automation-proposed', 'agent-waiting'],
    });
    expect(attentionQuerySchema.parse({}).kind).toBeUndefined();
    expect(attentionQuerySchema.safeParse({ kind: ['bogus'] }).success).toBe(false);
    expect(attention.before?.get('automation-proposed')).toEqual({
      occurredAt: new Date('2030-01-02T00:00:00.000Z'),
      id: decisionId,
    });
    expect(attentionQuerySchema.safeParse({ before: 'invalid' }).success).toBe(false);

    expect(
      FACTORY_ROUTE_CONTRACTS.attentionRead.pathSchema.parse({
        id: projectId,
        kind: 'automation-proposed',
        sourceId: decisionId,
        occurrence: String(Number.MAX_SAFE_INTEGER),
      }).occurrence,
    ).toBe(Number.MAX_SAFE_INTEGER);
    expect(
      FACTORY_ROUTE_CONTRACTS.attentionRead.pathSchema.safeParse({
        id: projectId,
        kind: 'automation-proposed',
        sourceId: decisionId,
        occurrence: '9007199254740992',
      }).success,
    ).toBe(false);
  });

  it('preserves governed transition validation and normalization', () => {
    expect(
      transitionBodySchema.parse({
        board: 'work',
        stage: 'planning',
        expectedRevision: 2,
        requestId: decisionId,
        cause: ' Human move ',
      }),
    ).toEqual({
      board: 'work',
      stage: 'planning',
      expectedRevision: 2,
      ingress: { type: 'human', identity: decisionId },
      cause: 'Human move',
    });
    expect(transitionBodySchema.safeParse({ board: 'work', stage: 'planning', expectedRevision: 0 }).success).toBe(
      false,
    );
  });

  it('parses a sidebar session-rows view, reading repeated pins and windows', () => {
    expect(sessionRowsQuerySchema.parse({})).toEqual({
      sort: 'activity',
      groupBy: 'none',
      owner: 'all',
      pin: new Set(),
      window: new Map(),
    });
    const view = sessionRowsQuerySchema.parse({
      owner: 'owner:user-2',
      children: 'true',
      pin: ['session-1', 'session-2', 'session-1'],
      window: ['board:work:25', 'user:500'],
    });
    expect(view.pin).toEqual(new Set(['session-1', 'session-2']));
    expect(view.window).toEqual(
      new Map([
        ['board:work', 25],
        ['user', 500],
      ]),
    );
    expect(view.owner).toBe('owner:user-2');
    for (const window of ['user:0', 'user:501', 'user:01', 'user:', ':5', 'user']) {
      expect(sessionRowsQuerySchema.safeParse({ window: [window] }).success, window).toBe(false);
    }
    expect(sessionRowsQuerySchema.safeParse({ window: ['user:1'] }).success).toBe(true);
    expect(sessionRowsQuerySchema.safeParse({ window: ['board:work:5', 'board:work:10'] }).success).toBe(false);
    for (const owner of ['someone', 'owner:', 'mine ']) {
      expect(sessionRowsQuerySchema.safeParse({ owner }).success, owner).toBe(false);
    }
    expect(sessionRowsQuerySchema.safeParse({ children: 'false' }).success).toBe(false);
  });

  it('accepts representative successful response envelopes', () => {
    const ATTENTION_KINDS = ['automation-failed', 'automation-proposed', 'agent-waiting'];
    expect(
      FACTORY_ROUTE_CONTRACTS.projectList.responseSchema.safeParse({ projects: [{ id: projectId, repositories: [] }] })
        .success,
    ).toBe(true);
    expect(
      FACTORY_ROUTE_CONTRACTS.workItemList.responseSchema.safeParse({
        workItems: [
          {
            id: projectId,
            workItem: {
              provider: 'github',
              kind: 'issue',
              key: 'acme/app#42',
              url: 'https://github.com/acme/app/issues/42',
              title: 'Fix login',
              state: 'open',
              labels: ['bug'],
              author: 'reporter',
            },
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      FACTORY_ROUTE_CONTRACTS.attentionList.responseSchema.safeParse({
        items: [],
        kinds: Object.fromEntries(ATTENTION_KINDS.map(kind => [kind, { open: 0, unread: 0, latest: null }])),
        hasMore: false,
      }).success,
    ).toBe(true);
  });
});

describe('Factory CLI metadata generator', () => {
  it('emits stable metadata, schemas, constraints, and inferred response shapes', () => {
    const first = buildFactoryApiCliArtifact();
    const second = buildFactoryApiCliArtifact();
    expect(first).toBe(second);
    expect(first).toContain('FACTORY_API_ROUTE_METADATA');
    expect(first).toContain('FACTORY_API_ROUTE_SCHEMAS');
    expect(first).toContain('"maxLength": 500');
    expect(first).toContain('"listProperty": "projects"');
  });

  it('resolves reused and optional array schemas for fields and response-shape inference', () => {
    const nested = z.object({ id: z.string().uuid() });
    const schema = factorySchemaToJsonSchema(
      z.object({
        items: z.array(nested).optional(),
        page: nested,
      }),
    );
    expect(extractSchemaProperties(schema)).toEqual(['items', 'page']);
    expect(inferFactoryResponseShape(schema)).toEqual({
      kind: 'object-property',
      listProperty: 'items',
      paginationProperty: 'page',
    });
  });

  it('keeps a list response a list when it gains optional properties', () => {
    const list = z.object({
      boards: z.array(z.string()),
      problems: z.array(z.string()).optional(),
      agents: z.array(z.string()).optional(),
    });
    expect(inferFactoryResponseShape(factorySchemaToJsonSchema(list))).toEqual({
      kind: 'object-property',
      listProperty: 'boards',
    });
    expect(
      inferFactoryResponseShape(factorySchemaToJsonSchema(FACTORY_ROUTE_CONTRACTS.boardCatalog.responseSchema)),
    ).toEqual({ kind: 'object-property', listProperty: 'boards' });

    const record = z.object({ id: z.string(), name: z.string(), revision: z.number(), tags: z.array(z.string()) });
    expect(inferFactoryResponseShape(factorySchemaToJsonSchema(record))).toEqual({ kind: 'single' });
  });

  it('writes deterministic output and rejects stale check-mode output', () => {
    const directory = mkdtempSync(join(tmpdir(), 'factory-cli-metadata-'));
    const outputPath = join(directory, 'generated.ts');
    try {
      generateFactoryApiCliRouteMetadata({ outputPath });
      expect(readFileSync(outputPath, 'utf8')).toBe(buildFactoryApiCliArtifact());
      expect(() => generateFactoryApiCliRouteMetadata({ outputPath, check: true })).not.toThrow();
      writeFileSync(outputPath, '// stale\n');
      expect(() => generateFactoryApiCliRouteMetadata({ outputPath, check: true })).toThrow(/stale/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
