import { readFile } from 'node:fs/promises';
import type { PlatformAgentTeams } from '@mastra/platform';
import type { Command } from 'commander';
import pc from 'picocolors';
import { options, print, projectClient } from '../platform/shared.js';
import { wrapAction } from '../utils.js';

/** Adds `teams`, `relationship` and `guidance` under `mastra agents`. */
export function registerAgentTeamsCommands(agents: Command) {
  agents
    .command('teams')
    .description('List agent teams: agents that can reach each other through their connection allowlists')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const view = await (await projectClient(opts)).agentTeams.get();
        print(opts, view, () => formatTeams(view));
      }),
    );

  const relationship = agents
    .command('relationship')
    .description('Manage the note one agent keeps about another, kept in the project Knowledge');

  relationship
    .command('set <from> <to>')
    .description('Set the note agent <from> keeps about agent <to>, in markdown. <from> must be a managed agent')
    .option('--note <markdown>', 'Note text')
    .option('--file <path>', 'Read the note from a file')
    .action(
      wrapAction(async (from: string, to: string, _opts, command: Command) => {
        const opts = options<{ note?: string; file?: string }>(command);
        const note = await textFrom(opts.note, opts.file, '--note');
        await (await projectClient(opts)).agentTeams.setRelationshipNote(from, to, note);
        print(opts, { from, to, note }, () => `${pc.green('Set the note')} ${from} keeps about ${to}`);
      }),
    );

  relationship
    .command('clear <from> <to>')
    .description('Remove the note agent <from> keeps about agent <to>')
    .action(
      wrapAction(async (from: string, to: string, _opts, command: Command) => {
        const opts = options(command);
        await (await projectClient(opts)).agentTeams.clearRelationshipNote(from, to);
        print(opts, { from, to, note: null }, () => `${pc.green('Cleared the note')} ${from} keeps about ${to}`);
      }),
    );

  const guidance = agents
    .command('guidance')
    .description('Show or set the project guidance every agent sees, kept in the project Knowledge');

  guidance
    .command('get')
    .description('Print the project guidance')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const { guidance: body } = await (await projectClient(opts)).agentTeams.get();
        print(opts, { guidance: body }, () => body || pc.dim('No guidance set.'));
      }),
    );

  guidance
    .command('set')
    .description('Replace the project guidance, in markdown. An empty --body clears it')
    .option('--body <markdown>', 'Guidance text')
    .option('--file <path>', 'Read the guidance from a file')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{ body?: string; file?: string }>(command);
        const body = await textFrom(opts.body, opts.file, '--body');
        await (await projectClient(opts)).agentTeams.setGuidance(body);
        print(opts, { guidance: body }, () =>
          pc.green(body ? 'Set the project guidance' : 'Cleared the project guidance'),
        );
      }),
    );
}

async function textFrom(inline: string | undefined, file: string | undefined, flag: string) {
  if ((inline === undefined) === (file === undefined)) throw new Error(`Pass either ${flag} or --file`);
  return inline ?? (await readFile(file!, 'utf8'));
}

function formatTeams(view: PlatformAgentTeams) {
  if (!view.teams.length) return pc.dim('No agents.');
  const lines = view.teams.flatMap((team, index) => [
    pc.bold(`Team ${index + 1}`),
    ...team.members.map(member => {
      const reach = view.connections[member.id];
      const connects =
        member.kind === 'deployed' ? pc.dim('deployed') : reach === null ? 'messages any agent' : connectsTo(reach);
      return `  ${member.name} (${member.id}) ${pc.dim('·')} ${connects}`;
    }),
    '',
  ]);
  lines.push(
    view.knowledge
      ? `${pc.dim('Guidance:')} ${view.guidance ? `${view.guidance.length} characters (mastra agents guidance get)` : 'none'}`
      : pc.dim('Relationship notes and guidance need Knowledge set up for the project.'),
  );
  return lines.join('\n');
}

function connectsTo(ids: string[] | undefined) {
  return ids?.length ? `messages ${ids.join(', ')}` : 'messages no agents';
}
