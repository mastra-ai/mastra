import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseProjectConfig } from './setup.js';

// The platform validates the full spec when a project is created; these catch the edits that
// would break a template before anyone tries it.
const dir = join(import.meta.dirname, '../../../project-templates');
const templates = readdirSync(dir).filter(file => file.endsWith('.project.yaml'));

type Template = {
  agents: Record<string, { connections?: Record<string, unknown>; connectionAllowlist?: string[] }>;
  connections?: Record<string, unknown>;
  factory?: {
    boards: Record<
      string,
      { phases: { key: string; nextPhases: string[]; runner?: { agent: string }; resumeOnChild?: string }[] }
    >;
    rules?: { target: { boardKey: string; phaseKey: string } }[];
  };
};

function keysNamed(value: unknown, name: string, path = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(key === name ? [`${path}${key}`] : []),
    ...keysNamed(child, name, `${path}${key}.`),
  ]);
}

describe('project templates', () => {
  it('ships the software-factory and red-team templates', () => {
    expect(templates.sort()).toEqual(['red-team.project.yaml', 'software-factory.project.yaml']);
  });

  it.each(templates)('%s parses the way mastra projects create reads it, and holds no secrets', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8'));
    expect(config).toMatchObject({ version: 1, project: { name: expect.any(String) } });
    expect(keysNamed(config, 'secret')).toEqual([]);
  });

  it.each(templates)('%s only refers to agents, connections and phases it declares', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    const agents = Object.keys(config.agents);
    const connections = Object.keys(config.connections ?? {});
    for (const agent of Object.values(config.agents)) {
      expect(agents).toEqual(expect.arrayContaining(agent.connectionAllowlist ?? []));
      expect(connections).toEqual(expect.arrayContaining(Object.keys(agent.connections ?? {})));
    }
    const boards = config.factory?.boards ?? {};
    for (const board of Object.values(boards)) {
      const phases = board.phases.map(phase => phase.key);
      for (const phase of board.phases) {
        expect(phases).toEqual(
          expect.arrayContaining([...phase.nextPhases, ...(phase.resumeOnChild ? [phase.resumeOnChild] : [])]),
        );
        if (phase.runner) expect(agents).toContain(phase.runner.agent);
      }
    }
    for (const { target } of config.factory?.rules ?? []) {
      expect(boards[target.boardKey]?.phases.map(phase => phase.key)).toContain(target.phaseKey);
    }
  });
});
