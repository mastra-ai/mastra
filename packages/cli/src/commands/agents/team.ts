import { readFile } from 'node:fs/promises';
import type { PlatformAgentRelationshipNote, PlatformAgentTeam, PlatformAgentTeamAgent } from '@mastra/platform';
import type { Command } from 'commander';
import pc from 'picocolors';
import { options, print, projectClient } from '../platform/shared.js';
import { wrapAction } from '../utils.js';

/** Adds `team`, `relationship` and `guidance` under `mastra agents`. */
export function registerAgentTeamCommands(agents: Command) {
  agents
    .command('team')
    .description(
      "Show the project's agent team: its guidance, its agents, and the groups their connection allowlists form",
    )
    .option('--agent <agentId>', "Show one agent's group, who it can reach and who can reach it")
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{ agent?: string }>(command);
        const team = await (await projectClient(opts)).agentTeam.get();
        if (opts.agent === undefined) return print(opts, team, () => formatTeam(team));
        const view = agentView(team, opts.agent);
        print(opts, view, () => formatAgent(team, view));
      }),
    );

  const relationship = agents
    .command('relationship')
    .description('Read and manage the notes agents keep about each other, kept in the project Knowledge');

  relationship
    .command('get <from> <to>')
    .description('Print the note agent <from> keeps about agent <to>')
    .action(
      wrapAction(async (from: string, to: string, _opts, command: Command) => {
        const opts = options(command);
        const view = await (await projectClient(opts)).agentTeam.getRelationshipNote(from, to);
        print(opts, view, () =>
          view.note === null ? pc.dim('No note.') : [view.note, ...noteDetails(view)].join('\n'),
        );
      }),
    );

  relationship
    .command('list <agentId>')
    .description('List the notes an agent keeps about others and the notes others keep about it')
    .action(
      wrapAction(async (agentId: string, _opts, command: Command) => {
        const opts = options(command);
        const view = await (await projectClient(opts)).agentTeam.listRelationshipNotes(agentId);
        print(opts, view, () =>
          [
            pc.bold(`Notes ${agentId} keeps`),
            ...noteList(view.own, note => `About ${note.to}`),
            '',
            pc.bold(`Notes about ${agentId}`),
            ...noteList(view.about, note => `By ${note.from}`),
          ].join('\n'),
        );
      }),
    );

  relationship
    .command('set <from> <to>')
    .description('Set the note agent <from> keeps about agent <to>, in markdown. <from> must be a managed agent')
    .option('--note <markdown>', 'Note text')
    .option('--file <path>', 'Read the note from a file')
    .action(
      wrapAction(async (from: string, to: string, _opts, command: Command) => {
        const opts = options<{ note?: string; file?: string }>(command);
        const note = await textFrom(opts.note, opts.file, '--note');
        await (await projectClient(opts)).agentTeam.setRelationshipNote(from, to, note);
        print(opts, { from, to, note }, () => `${pc.green('Set the note')} ${from} keeps about ${to}`);
      }),
    );

  relationship
    .command('clear <from> <to>')
    .description('Remove the note agent <from> keeps about agent <to>')
    .action(
      wrapAction(async (from: string, to: string, _opts, command: Command) => {
        const opts = options(command);
        await (await projectClient(opts)).agentTeam.clearRelationshipNote(from, to);
        print(opts, { from, to, note: null }, () => `${pc.green('Cleared the note')} ${from} keeps about ${to}`);
      }),
    );

  const guidance = agents
    .command('guidance')
    .description("Show or set the team's guidance, which applies to every agent in the project");

  guidance
    .command('get')
    .description('Print the team guidance')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options(command);
        const { guidance: body } = await (await projectClient(opts)).agentTeam.get();
        print(opts, { guidance: body }, () => body || pc.dim('No guidance set.'));
      }),
    );

  guidance
    .command('set')
    .description('Replace the team guidance, in markdown. An empty --body clears it')
    .option('--body <markdown>', 'Guidance text')
    .option('--file <path>', 'Read the guidance from a file')
    .action(
      wrapAction(async (_opts, command: Command) => {
        const opts = options<{ body?: string; file?: string }>(command);
        const body = await textFrom(opts.body, opts.file, '--body');
        await (await projectClient(opts)).agentTeam.setGuidance(body);
        print(opts, { guidance: body }, () => pc.green(body ? 'Set the team guidance' : 'Cleared the team guidance'));
      }),
    );
}

async function textFrom(inline: string | undefined, file: string | undefined, flag: string) {
  if ((inline === undefined) === (file === undefined)) throw new Error(`Pass either ${flag} or --file`);
  return inline ?? (await readFile(file!, 'utf8'));
}

function noteDetails(note: PlatformAgentRelationshipNote) {
  const details = [note.author && `by ${note.author}`, note.updatedAt && `updated ${note.updatedAt}`].filter(Boolean);
  return details.length ? [pc.dim(details.join(' · '))] : [];
}

function noteList(notes: PlatformAgentRelationshipNote[], heading: (note: PlatformAgentRelationshipNote) => string) {
  if (!notes.length) return [pc.dim('  No notes.')];
  return notes.flatMap(note => [
    `  ${pc.cyan(heading(note))}`,
    ...note.note!.split('\n').map(line => `    ${line}`),
    ...noteDetails(note).map(line => `    ${line}`),
  ]);
}

/** One agent's place in the team, as `mastra agents team --agent` prints it. */
interface AgentView {
  agent: PlatformAgentTeamAgent;
  /** The IDs of the agents in its group, itself included. */
  group: string[];
  /** The agents it may message; `null` for any agent. Deployed agents have no allowlist on the Platform. */
  reaches: string[] | null;
  /** The managed agents that may message it. */
  reachedBy: string[];
}

function agentView(team: PlatformAgentTeam, agentId: string): AgentView {
  const agent = team.agents.find(a => a.id === agentId);
  if (!agent) throw new Error(`Agent ${agentId} is not in the project team`);
  return {
    agent,
    group: team.components.find(ids => ids.includes(agentId)) ?? [agentId],
    reaches: agent.kind === 'managed' ? agent.connections : [],
    reachedBy: team.agents
      .filter(
        a => a.id !== agentId && a.kind === 'managed' && (a.connections === null || a.connections.includes(agentId)),
      )
      .map(a => a.id),
  };
}

function formatTeam(team: PlatformAgentTeam) {
  const lines = [pc.bold('Guidance'), ...guidanceLines(team), ''];
  if (!team.agents.length) return [...lines, pc.dim('No agents.')].join('\n');
  lines.push(pc.bold('Agents'), ...team.agents.map(agent => `  ${label(agent)} ${pc.dim('·')} ${reach(agent)}`), '');
  lines.push(
    pc.bold('Groups within the team'),
    pc.dim('  Agents that can reach each other, directly or through others.'),
  );
  team.components.forEach((ids, index) => lines.push(`  Group ${index + 1}: ${names(team, ids)}`));
  return lines.join('\n');
}

function formatAgent(team: PlatformAgentTeam, view: AgentView) {
  const index = team.components.findIndex(ids => ids.includes(view.agent.id));
  const others = view.group.filter(id => id !== view.agent.id);
  return [
    pc.bold(label(view.agent)),
    `  ${pc.dim('Group:')}      ${index >= 0 ? `${index + 1} of ${team.components.length}` : '—'}${others.length ? ` (with ${names(team, others)})` : ', on its own'}`,
    `  ${pc.dim('Reaches:')}    ${
      view.agent.kind === 'deployed'
        ? 'deployed agent; the Platform keeps no allowlist for it'
        : view.reaches === null
          ? 'any agent'
          : view.reaches.length
            ? names(team, view.reaches)
            : 'no agents'
    }`,
    `  ${pc.dim('Reached by:')} ${view.reachedBy.length ? names(team, view.reachedBy) : 'no agents'}`,
  ].join('\n');
}

function guidanceLines(team: PlatformAgentTeam) {
  if (!team.knowledge) return [pc.dim('  Relationship notes and guidance need Knowledge set up for the project.')];
  if (!team.guidance) return [pc.dim('  No guidance set.')];
  return team.guidance.split('\n').map(line => `  ${line}`);
}

function label(agent: PlatformAgentTeamAgent) {
  return `${agent.name} (${agent.id})`;
}

function reach(agent: PlatformAgentTeamAgent) {
  if (agent.kind === 'deployed') return pc.dim('deployed');
  if (agent.connections === null) return 'messages any agent';
  return agent.connections.length ? `messages ${agent.connections.join(', ')}` : 'messages no agents';
}

function names(team: PlatformAgentTeam, ids: string[]) {
  return ids.map(id => team.agents.find(a => a.id === id)?.name ?? id).join(', ');
}
