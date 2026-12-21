import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters as plain } from 'node:util';
import type { PlatformAgentTeam } from '@mastra/platform';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mastraCli, startPlatformApi } from '../platform/__fixtures__/platform-api.js';

let platform: Awaited<ReturnType<typeof startPlatformApi>>;
let cli: Awaited<ReturnType<typeof mastraCli>>;
let projectId: string;

beforeAll(async () => {
  platform = await startPlatformApi();
});
afterAll(() => platform.close());
afterEach(() => cli?.cleanup());

beforeEach(async () => {
  cli = await mastraCli(platform.url);
  projectId = (await cli.json<{ id: string }>(['projects', 'create', 'Support Desk'])).id;
  cli.env.MASTRA_PROJECT_ID = projectId;
}, 60_000);

async function createAgent(name: string, connectionAllowlist?: string[]) {
  const { id } = await cli.json<{ id: string }>(['agents', 'create', '--name', name, '--instructions', 'Hi']);
  if (connectionAllowlist) platform.agents.get(id)!.connectionAllowlist = connectionAllowlist;
  return id;
}

describe('mastra agents team', () => {
  it('shows the one project team: guidance, agents, and the groups they form', async () => {
    const triage = await createAgent('Triage', []);
    const billing = await createAgent('Billing', []);
    const intake = await createAgent('Intake', []);
    platform.agents.get(triage)!.connectionAllowlist = [billing, 'deploy:env_web:support'];
    await cli.run(['agents', 'guidance', 'set', '--body', 'Be brief.\nEscalate outages.']);

    // The Platform lists each group as a `teams` entry; the CLI reshapes it into one team.
    const team = await cli.json<PlatformAgentTeam>(['agents', 'team']);
    const settings = { editOwnNotes: false, editProjectGuidance: false, teamContextTokens: 4000 };
    expect(team).toEqual({
      guidance: 'Be brief.\nEscalate outages.',
      knowledge: true,
      agents: [
        { id: triage, kind: 'managed', name: 'Triage', connections: [billing, 'deploy:env_web:support'], settings },
        { id: billing, kind: 'managed', name: 'Billing', connections: [], settings },
        { id: 'deploy:env_web:support', kind: 'deployed', name: 'support' },
        { id: intake, kind: 'managed', name: 'Intake', connections: [], settings },
      ],
      components: [[triage, billing, 'deploy:env_web:support'], [intake]],
    });

    const text = await cli.run(['agents', 'team']);
    expect(text.exitCode, text.stderr).toBe(0);
    const out = plain(text.stdout);
    expect(out).toContain('Guidance\n  Be brief.\n  Escalate outages.\n');
    expect(out).toContain(`Triage (${triage}) · messages ${billing}, deploy:env_web:support`);
    expect(out).toContain(`Intake (${intake}) · messages no agents`);
    expect(out).toContain('support (deploy:env_web:support) · deployed');
    expect(out).toContain('Groups within the team');
    expect(out).toContain('Group 1: Triage, Billing, support\n  Group 2: Intake');
    expect(out).not.toMatch(/\bteams\b|Team \d/);
  }, 120_000);

  it("shows one agent's group, who it can reach and who can reach it", async () => {
    const triage = await createAgent('Triage', []);
    const billing = await createAgent('Billing', []);
    const open = await createAgent('Open');
    platform.agents.get(triage)!.connectionAllowlist = [billing];

    const text = await cli.run(['agents', 'team', '--agent', billing]);
    expect(text.exitCode, text.stderr).toBe(0);
    expect(plain(text.stdout).split('\n')).toEqual([
      `Billing (${billing})`,
      '  Group:      1 of 1 (with Triage, Open)',
      '  Reaches:    no agents',
      '  Reached by: Triage, Open',
    ]);

    expect(await cli.json(['agents', 'team', '--agent', open])).toMatchObject({
      group: [triage, billing, open],
      reaches: null,
      reachedBy: [],
    });

    const missing = await cli.run(['agents', 'team', '--agent', 'agent_x']);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain('Agent agent_x is not in the project team');
  }, 120_000);

  it('puts agents without an allowlist in one group with every agent', async () => {
    const triage = await createAgent('Triage');
    const billing = await createAgent('Billing');
    const intake = await createAgent('Intake', []);

    const team = await cli.json<PlatformAgentTeam>(['agents', 'team']);
    expect(team.components.map(ids => [...ids].sort())).toEqual([[triage, billing, intake].sort()]);
    expect(team.agents.map(a => (a.kind === 'managed' ? a.connections : undefined))).toEqual([null, null, []]);

    const text = plain((await cli.run(['agents', 'team'])).stdout);
    expect(text).toContain(`Triage (${triage}) · messages any agent`);
    expect(text).toContain('Guidance\n  No guidance set.');
  }, 120_000);

  it('sets and clears the note one agent keeps about another', async () => {
    const triage = await createAgent('Triage');
    const billing = await createAgent('Billing');
    const key = `${projectId}/${triage}#${billing}`;

    const set = await cli.run(['agents', 'relationship', 'set', triage, billing, '--note', 'Hand off **refunds**.']);
    expect(set.exitCode, set.stderr).toBe(0);
    expect(plain(set.stdout)).toBe(`Set the note ${triage} keeps about ${billing}`);
    expect(platform.relationshipNotes.get(key)).toBe('Hand off **refunds**.');

    const file = join(cli.cwd, 'note.md');
    await writeFile(file, '# Billing\nOwns invoices.\n');
    await cli.run(['agents', 'relationship', 'set', triage, billing, '--file', file]);
    expect(platform.relationshipNotes.get(key)).toBe('# Billing\nOwns invoices.\n');

    expect(await cli.json(['agents', 'relationship', 'clear', triage, billing])).toEqual({
      from: triage,
      to: billing,
      note: null,
    });
    expect(platform.relationshipNotes.has(key)).toBe(false);
  }, 120_000);

  it('needs exactly one source for a note and reports server refusals', async () => {
    const triage = await createAgent('Triage');

    const neither = await cli.run(['agents', 'relationship', 'set', triage, 'agent_x']);
    expect(neither.exitCode).toBe(1);
    expect(neither.stderr).toContain('Pass either --note or --file');

    const self = await cli.run(['agents', 'relationship', 'set', triage, triage, '--note', 'me']);
    expect(self.exitCode).toBe(1);
    expect(self.stderr).toContain('failed (400): An agent keeps no note about itself');

    const missing = await cli.run(['agents', 'relationship', 'set', triage, 'agent_x', '--note', 'who?']);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain('failed (404): Agent not found');

    platform.withoutKnowledge.add(projectId);
    const noKnowledge = await cli.run(['agents', 'guidance', 'set', '--body', 'Be kind.']);
    expect(noKnowledge.exitCode).toBe(1);
    expect(noKnowledge.stderr).toContain('failed (409): Set up Knowledge');
  }, 120_000);

  it('sets, shows and clears the project guidance', async () => {
    await createAgent('Triage');

    const file = join(cli.cwd, 'guidance.md');
    await writeFile(file, 'Escalate outages to on-call.');
    const set = await cli.run(['agents', 'guidance', 'set', '--file', file]);
    expect(set.exitCode, set.stderr).toBe(0);
    expect(plain(set.stdout)).toBe('Set the team guidance');

    const shown = await cli.run(['agents', 'guidance', 'get']);
    expect(shown.stdout.trim()).toBe('Escalate outages to on-call.');
    expect(await cli.json(['agents', 'guidance', 'get'])).toEqual({ guidance: 'Escalate outages to on-call.' });

    await cli.run(['agents', 'guidance', 'set', '--body', '']);
    expect(platform.guidance.has(projectId)).toBe(false);
    expect(plain((await cli.run(['agents', 'guidance', 'get'])).stdout).trim()).toBe('No guidance set.');
  }, 120_000);
});
