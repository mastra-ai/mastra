import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters as plain } from 'node:util';
import type { PlatformAgentTeams } from '@mastra/platform';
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

describe('mastra agents teams', () => {
  it('groups agents into teams by who can message whom', async () => {
    const triage = await createAgent('Triage', []);
    const billing = await createAgent('Billing', []);
    const intake = await createAgent('Intake', []);
    platform.agents.get(triage)!.connectionAllowlist = [billing];

    const view = await cli.json<PlatformAgentTeams>(['agents', 'teams']);
    expect(view.teams.map(t => t.members.map(m => m.name))).toEqual([['Triage', 'Billing'], ['Intake']]);
    expect(view.connections).toEqual({ [triage]: [billing], [billing]: [], [intake]: [] });
    expect(view).toMatchObject({ knowledge: true, guidance: '', projectScopeId: null });

    const text = await cli.run(['agents', 'teams']);
    expect(text.exitCode, text.stderr).toBe(0);
    expect(plain(text.stdout)).toContain(`Team 1\n  Triage (${triage}) · messages ${billing}`);
    expect(plain(text.stdout)).toContain(`Intake (${intake}) · messages no agents`);
  }, 120_000);

  it('puts agents without an allowlist in one team with every agent', async () => {
    const triage = await createAgent('Triage');
    const billing = await createAgent('Billing');
    const intake = await createAgent('Intake', []);

    const view = await cli.json<PlatformAgentTeams>(['agents', 'teams']);
    expect(view.teams.map(t => t.members.map(m => m.id).sort())).toEqual([[triage, billing, intake].sort()]);
    expect(view.connections).toEqual({ [triage]: null, [billing]: null, [intake]: [] });

    const text = await cli.run(['agents', 'teams']);
    expect(plain(text.stdout)).toContain(`Triage (${triage}) · messages any agent`);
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
    expect(plain(set.stdout)).toBe('Set the project guidance');

    const shown = await cli.run(['agents', 'guidance', 'get']);
    expect(shown.stdout.trim()).toBe('Escalate outages to on-call.');
    expect(await cli.json(['agents', 'guidance', 'get'])).toEqual({ guidance: 'Escalate outages to on-call.' });

    await cli.run(['agents', 'guidance', 'set', '--body', '']);
    expect(platform.guidance.has(projectId)).toBe(false);
    expect(plain((await cli.run(['agents', 'guidance', 'get'])).stdout).trim()).toBe('No guidance set.');
  }, 120_000);
});
