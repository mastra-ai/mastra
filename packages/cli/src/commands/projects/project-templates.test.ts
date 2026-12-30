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
      description?: string;
      sharedFiles?: 'read' | 'write';
      editProjectGuidance?: boolean;
      unattendedEdits?: boolean;
      vault?: { github?: { app?: string; preset?: string } };
      skills?: string[];
    }
  >;
  skills?: Record<string, { name: string; description?: string; instructions: string }>;
  knowledge?: { key: string }[];
  connections?: Record<string, { provider: string }>;
  importers?: Record<string, { connection: string }>;
  githubApps?: Record<string, unknown>;
  mcpServers?: Record<string, unknown>;
  schedules?: Record<string, { agent: string }>;
  factory?: {
    incidentio?: { connection: string };
    boards: Record<
      string,
      {
        phases: {
          key: string;
          autoStart?: boolean;
          nextPhases: string[];
          runner?: { agent: string; context?: string };
          outcomes?: { key: string; to: string }[];
        }[];
      }
    >;
    rules?: { name: string; target: { boardKey: string; phaseKey: string } }[];
    versionControl?: Record<string, { connection: string }>;
    intake?: { source: string }[];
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
  it.each(templates)('%s parses the way mastra projects create reads it, and holds no secrets', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8'));
    expect(config).toMatchObject({ version: 1, project: { name: expect.any(String) } });
    expect(keysNamed(config, 'secret')).toEqual([]);
  });

  it.each(templates)('%s declares every variable it uses and uses every one it declares', file => {
    const text = readFileSync(join(dir, file), 'utf8');
    const { variables = {} } = parseProjectConfig(file, text) as { variables?: Record<string, unknown> };
    const used = [...text.matchAll(/\{\{variables\.([^}]*)\}\}/g)].map(([, key]) => key);
    expect([...new Set(used)].sort()).toEqual(Object.keys(variables).sort());
  });

  it.each(templates)('%s keeps agent and skill descriptions within the 200 characters setup accepts', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    for (const { description = '' } of [...Object.values(config.agents ?? {}), ...Object.values(config.skills ?? {})]) {
      expect(description.length).toBeLessThanOrEqual(200);
    }
  });

  it.each(templates)('%s asks a person before an agent changes agents, unless it edits unattended', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    for (const agent of Object.values(config.agents ?? {})) {
      const { builtinTools = [], builtinToolApproval = [], unattendedEdits, instructions } = agent;
      const changesAgents = ['create_agent', 'update_agent', 'update_self', 'create_skill', 'update_skill'].filter(
        tool => builtinTools.includes(tool),
      );
      if (!unattendedEdits) {
        expect(builtinToolApproval).toEqual(expect.arrayContaining(changesAgents));
      } else if (changesAgents.length) {
        // An unattended editor's instructions must bound what it may change on its own.
        expect(instructions).toMatch(/Never remove a rule about/);
        expect(instructions).toMatch(/Widen access only when a person asks/);
      }
    }
  });

  it.each([
    ['blue-team.project.yaml', 'coordinator'],
    ['red-team.project.yaml', 'threat-modeler'],
  ])('%s lets its leader read and change the whole team, never unattended', (file, leader) => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    const { builtinTools, unattendedEdits } = config.agents![leader]!;
    expect(builtinTools).toEqual(
      expect.arrayContaining(['list_agents', 'get_agent', 'update_agent', 'update_self', 'get_skill', 'update_skill']),
    );
    expect(unattendedEdits).toBeUndefined();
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

  it.each(templates)('%s lets agents use the shared files their instructions and skills mention', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    for (const { instructions, skills = [], sharedFiles } of Object.values(config.agents ?? {})) {
      const text = [instructions, ...skills.map(skill => config.skills?.[skill]?.instructions)].join();
      const needed = text.includes('shared_files_save') ? 'write' : text.includes('shared_files_') ? 'read' : undefined;
      if (needed) expect(sharedFiles).toBe(needed);
    }
  });

  it('blue-team.project.yaml gives Intel its own read-only GitHub App to map repositories with', () => {
    const file = 'blue-team.project.yaml';
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    expect(config.agents!.intel!.vault?.github).toEqual({ preset: 'read_only' });
  });

  it('blue-team.project.yaml leaves the pages that approve or excuse activity to people', () => {
    const file = 'blue-team.project.yaml';
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template & {
      knowledge: { key: string }[];
    };
    const forbidden = config.agents!.intel!.instructions.replace(/\s+/g, ' ').match(/Never edit ([^:]+):/)?.[1];
    for (const page of ['expected-activity', 'custom-checks', 'approved-reports', 'remediations']) {
      expect(config.knowledge.map(({ key }) => key)).toContain(page);
      expect(forbidden).toContain(page);
    }
  });

  it('red-team.project.yaml drafts plans by itself but leaves starting an audit to a person', () => {
    const file = 'red-team.project.yaml';
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    const phases = config.factory!.boards!['code-audits']!.phases;
    const starts = (key: string) => phases.find(phase => phase.key === key)?.autoStart ?? false;
    expect(starts('model')).toBe(true);
    expect(starts('audit')).toBe(false);
    expect(phases.find(phase => phase.key === 'model')?.nextPhases).not.toContain('audit');
  });

  it('hands findings from Red Team to Blue Team through one Linear project, with a person at each end', () => {
    const [red, blue] = ['red-team.project.yaml', 'blue-team.project.yaml'].map(
      file => parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template,
    );
    const project = 'Red Team Findings';
    expect(red!.skills!['hand-off-a-finding']!.instructions).toContain(`"${project}"`);
    expect(blue!.skills!['bring-in-red-team-findings']!.instructions).toContain(`"${project}"`);
    // Unfixed findings must not be copied into Knowledge, which every agent reads.
    expect(blue!.importers!.tickets).toMatchObject({ settings: { excludeProjects: [project] } });

    const assessments = red!.factory!.boards!['security-assessments']!.phases;
    const agentMoves = assessments.flatMap(phase => (phase.outcomes ?? []).map(({ to }) => to));
    expect(agentMoves).not.toContain('hand-off');
    // An agent can still move a card there with the tool; without autoStart that run waits for a person.
    expect(assessments.find(phase => phase.key === 'hand-off')?.autoStart).toBeUndefined();
    const maintenance = blue!.factory!.boards!['security-maintenance']!.phases;
    expect(maintenance[0]).toMatchObject({ key: 'intake', kind: 'resting' });
    expect(maintenance.find(phase => phase.key === 'fix')?.autoStart).toBeUndefined();
    expect(blue!.agents!.compliance!.builtinTools).not.toContain('factory_transition_work_item');
  });

  it('lets Blue Team agents save expected activity only while a person is talking to them', () => {
    const file = 'blue-team.project.yaml';
    const { agents = {}, knowledge } = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    expect(knowledge?.map(page => page.key)).toContain('expected-activity');
    const recorders = Object.keys(agents).filter(key => agents[key]!.skills?.includes('record-expected-activity'));
    expect(recorders).toEqual(['coordinator', 'threat-hunter']);
    for (const key of recorders) {
      // Platform drops this right in runs a schedule or card starts, unless unattendedEdits is on. Those
      // runs read logs an attacker can write to, so they must never decide what's expected.
      expect(agents[key]).toMatchObject({ editProjectGuidance: true });
      expect(agents[key]).not.toHaveProperty('unattendedEdits');
    }
    for (const key of [...recorders, 'investigator']) {
      expect(agents[key]!.instructions).toMatch(/Read the[^.]*Expected\s+activity/);
    }
  });

  it('has the Investigator triage alerts and Sazabi problems before the Blue Leader tells people', () => {
    const file = 'blue-team.project.yaml';
    const { agents, factory, schedules } = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    const alertRule = factory!.rules!.find(({ name }) => name === 'Investigate new incident.io alerts');
    expect(alertRule?.target).toEqual({ boardKey: 'incident-response', phaseKey: 'triage' });
    expect(schedules!['problem-check']!.agent).toBe('investigator');
    expect(schedules!['incident-watch']!.agent).toBe('coordinator');

    const phases = factory!.boards!['incident-response']!.phases;
    const [triage, tellTeam] = ['triage', 'tell-team'].map(key => phases.find(phase => phase.key === key)!);
    expect(triage!.outcomes?.filter(({ to }) => to === 'tell-team').map(({ key }) => key)).toEqual(['act', 'blocked']);
    expect([triage!.runner?.agent, tellTeam!.runner?.agent]).toEqual(['investigator', 'coordinator']);
    // Phases that name the same context share one session, so these two agents each need their own.
    expect(triage!.runner?.context).not.toBe(tellTeam!.runner?.context);

    expect(agents!.investigator!.connections).not.toHaveProperty('slack');
    expect(agents!.investigator!.mcp).toMatchObject({
      sazabi: { alwaysAllow: ['projects_list', 'logs_ask', 'issues_list', 'issues_get'] },
    });
  });

  it.each(templates)('%s gives agents the tools their instructions and skills name', file => {
    const config = parseProjectConfig(file, readFileSync(join(dir, file), 'utf8')) as Template;
    for (const [key, agent] of Object.entries(config.agents ?? {})) {
      const text = [
        agent.instructions,
        ...(agent.skills ?? []).map(skill => config.skills?.[skill]?.instructions),
      ].join();
      const named =
        text.match(
          /\b((factory|slack|incident_io|vanta|linear|github|agent)_[a-z_]+|run_query|list_tables|get_table_schema|projects_list|issues_(?:list|get)|logs_ask|subimage[A-Z][A-Za-z]+)\b/g,
        ) ?? [];
      const granted = [
        ...(agent.builtinTools ?? []),
        ...Object.values(agent.connections ?? {}).flatMap(
          connection => (connection as { allowTools?: string[] }).allowTools ?? [],
        ),
        // MCP tools that need no approval, because a scheduled run has nobody to ask.
        ...Object.values(agent.mcp ?? {}).flatMap(server => (server as { alwaysAllow?: string[] }).alwaysAllow ?? []),
        // Every Factory phase run gets this one.
        'factory_report_outcome',
        // A field of an incident, not a tool.
        'slack_channel_id',
      ];
      expect({ key, missing: named.filter(tool => !granted.includes(tool)) }).toEqual({ key, missing: [] });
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
    const sharedApps = Object.values(config.agents ?? {}).flatMap(({ vault }) => vault?.github?.app ?? []);
    expect([...new Set(sharedApps)].sort()).toEqual(Object.keys(config.githubApps ?? {}).sort());
    // An agent loads a skill because its instructions say when, so each one it lists is named there.
    const listedSkills = Object.values(config.agents ?? {}).flatMap(({ skills = [], instructions }) => {
      for (const key of skills) {
        expect(instructions.replace(/\s+/g, ' ')).toContain(`${config.skills?.[key]?.name} skill`);
      }
      return skills;
    });
    expect([...new Set(listedSkills)].sort()).toEqual(Object.keys(config.skills ?? {}).sort());
    for (const { agent } of Object.values(config.schedules ?? {})) expect(agents).toContain(agent);
    for (const { connection } of Object.values(config.importers ?? {})) expect(connections).toContain(connection);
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
        expect(phases).toEqual(expect.arrayContaining(phase.nextPhases));
        for (const { to } of phase.outcomes ?? []) expect([phase.key, ...phase.nextPhases]).toContain(to);
        if (phase.runner) expect(agents).toContain(phase.runner.agent);
      }
    }
    for (const { target } of config.factory?.rules ?? []) {
      expect(boards[target.boardKey]?.phases.map(phase => phase.key)).toContain(target.phaseKey);
    }
  });
});
