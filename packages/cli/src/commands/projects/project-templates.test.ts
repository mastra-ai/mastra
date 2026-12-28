import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseProjectConfig } from './setup.js';

// The platform validates the full spec when a project is created; these catch the edits that
// would break a template before anyone tries it.
const dir = join(import.meta.dirname, '../../../project-templates');
const templates = readdirSync(dir).filter(file => /\.(ya?ml|json)$/.test(file));

type Template = {
  agents?: Record<
    string,
    {
      connections?: Record<string, unknown>;
      connectionAllowlist?: string[];
      relationships?: Record<string, string>;
      mcp?: Record<string, unknown>;
      builtinTools?: string[];
      builtinToolApproval?: string[];
      instructions: string;
      sharedFiles?: 'read' | 'write';
      vault?: { grants?: Record<string, { credential: { source: string } }> };
    }
  >;
  connections?: Record<string, { provider: string }>;
  mcpServers?: Record<string, unknown>;
  schedules?: Record<string, { agent: string }>;
  factory?: {
    incidentio?: { connection: string };
    boards: Record<
      string,
      {
        phases: {
          key: string;
          nextPhases: string[];
          runner?: { agent: string };
          resumeOnChild?: string;
          outcomes?: { to: string }[];
        }[];
      }
    >;
    rules?: { target: { boardKey: string; phaseKey: string } }[];
    versionControl?: Record<string, { connection: string }>;
    intake?: { source: string }[];
  };
};

// The fields projectConfigSchema accepts once mastra-ai/platform#8455 is deployed. A template that uses any
// other field is rejected by `mastra projects create`, so add a field here only once the platform ships it.
const PROJECT_FIELDS = [
  'version',
  'project',
  'connections',
  'mcpServers',
  'schedules',
  'agents',
  'knowledge',
  'files',
  'factory',
];
const AGENT_FIELDS = [
  'name',
  'description',
  'instructions',
  'model',
  'codingPrompt',
  'connectionAllowlist',
  'relationships',
  'mcp',
  'connections',
  'builtinTools',
  'builtinToolApproval',
  'browser',
  'browserToolPolicy',
  'vault',
  'deployMcp',
  'isolatedEnvironment',
  'editProjectGuidance',
  'sharedFiles',
];
const FACTORY_FIELDS = ['boards', 'rules', 'incidentio', 'versionControl', 'intake'];
const GRANT_SOURCES = ['http_header', 'gcp-logging', 'gcp-monitoring', 'gcp-asset-inventory', 'platform-agent'];

function keysNamed(value: unknown, name: string, path = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(key === name ? [`${path}${key}`] : []),
    ...keysNamed(child, name, `${path}${key}.`),
  ]);
}

describe('project templates', () => {
  it.each(templates)('%s parses the way mastra projects create reads it, and holds no secrets', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8'));
    expect(config).toMatchObject({ version: 1, project: { name: expect.any(String) } });
    expect(keysNamed(config, 'secret')).toEqual([]);
  });

  it.each(templates)('%s asks a person before an agent changes agents', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    for (const { builtinTools = [], builtinToolApproval = [] } of Object.values(config.agents ?? {})) {
      const changesAgents = ['create_agent', 'update_agent', 'update_self'].filter(tool => builtinTools.includes(tool));
      expect(builtinToolApproval).toEqual(expect.arrayContaining(changesAgents));
    }
  });

  it.each(templates)('%s only uses fields the platform accepts', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    expect(PROJECT_FIELDS).toEqual(expect.arrayContaining(Object.keys(config)));
    expect(FACTORY_FIELDS).toEqual(expect.arrayContaining(Object.keys(config.factory ?? {})));
    for (const agent of Object.values(config.agents ?? {})) {
      expect(AGENT_FIELDS).toEqual(expect.arrayContaining(Object.keys(agent)));
      for (const { credential } of Object.values(agent.vault?.grants ?? {})) {
        expect(GRANT_SOURCES).toContain(credential.source);
      }
    }
  });

  it.each(templates)('%s tells agents who can message each other what they do for each other', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template & {
      knowledge?: { key: string; body: string }[];
    };
    for (const { connectionAllowlist = [], relationships = {}, builtinTools = [] } of Object.values(
      config.agents ?? {},
    )) {
      expect(Object.keys(relationships).sort()).toEqual([...connectionAllowlist].sort());
      if (connectionAllowlist.length) expect(builtinTools).toContain('agent_signal_send');
    }
    expect(config.knowledge?.find(page => page.key === 'guidance')?.body).toMatch(/^Goal: /);
  });

  it.each(templates)('%s lets agents use the shared files their instructions mention', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    for (const { instructions, sharedFiles } of Object.values(config.agents ?? {})) {
      const needed = instructions.includes('shared_files_save')
        ? 'write'
        : instructions.includes('shared_files_')
          ? 'read'
          : undefined;
      if (needed) expect(sharedFiles).toBe(needed);
    }
  });

  it.each(templates)('%s only refers to agents, connections and phases it declares', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    const agents = Object.keys(config.agents ?? {});
    const connections = Object.keys(config.connections ?? {});
    for (const agent of Object.values(config.agents ?? {})) {
      expect(agents).toEqual(expect.arrayContaining(agent.connectionAllowlist ?? []));
      expect(connections).toEqual(expect.arrayContaining(Object.keys(agent.connections ?? {})));
      expect(Object.keys(config.mcpServers ?? {})).toEqual(expect.arrayContaining(Object.keys(agent.mcp ?? {})));
    }
    for (const { agent } of Object.values(config.schedules ?? {})) expect(agents).toContain(agent);
    if (config.factory?.incidentio) {
      expect(config.connections?.[config.factory.incidentio.connection]?.provider).toBe('incident-io');
    }
    const bindings = config.factory?.versionControl ?? {};
    for (const { connection } of Object.values(bindings)) expect(connections).toContain(connection);
    for (const { source } of config.factory?.intake ?? []) expect(Object.keys(bindings)).toContain(source);
    const boards = config.factory?.boards ?? {};
    for (const board of Object.values(boards)) {
      const phases = board.phases.map(phase => phase.key);
      for (const phase of board.phases) {
        expect(phases).toEqual(
          expect.arrayContaining([...phase.nextPhases, ...(phase.resumeOnChild ? [phase.resumeOnChild] : [])]),
        );
        for (const { to } of phase.outcomes ?? []) expect([phase.key, ...phase.nextPhases]).toContain(to);
        if (phase.runner) expect(agents).toContain(phase.runner.agent);
      }
    }
    for (const { target } of config.factory?.rules ?? []) {
      expect(boards[target.boardKey]?.phases.map(phase => phase.key)).toContain(target.phaseKey);
    }
  });
});
