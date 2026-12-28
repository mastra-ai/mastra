import type { MastraProject } from '@mastra/platform';
import { describeError } from '../conversation.js';

/** The thread setting that keeps a thread's team snapshot, so the thread reads the same team throughout. */
export const TEAM_SNAPSHOT_SETTING = 'workstation.teamSnapshot';

/** The most agents a snapshot lists by name; the rest are counted. */
const MAX_AGENTS = 40;
/** The most of an agent's tools, skills or callable agents a snapshot names. */
const MAX_NAMES = 12;
const MAX_DESCRIPTION = 280;

const OPERATOR_INSTRUCTIONS = `Acting as operator: the person leads a team of managed agents on the Platform, and you coordinate
it from here. You work on this machine's files yourself; the agents work on the Platform with their own
tools, connections and memory, and can't see these files.
- When a task falls within an agent's role, delegate it with delegate_task rather than doing that agent's
  job here, and say in a sentence which agent you chose and why.
- Write each delegated task so it stands alone: the goal, the context and any file content it needs, what
  done looks like, and what to report back. One outcome per task; split larger work across tasks.
- delegate_task returns at once. Report the agent and thread id and carry on instead of waiting or polling.
  To add to, correct or redirect that work later, signal_agent into the same thread rather than delegating
  it again.
- Before delegating anything that acts on the outside world (sending, publishing, paying, deleting), check
  with the person unless they already asked for exactly that.
- When no agent fits, do the work yourself if you can, or propose creating or configuring an agent
  (create_agent, update_agent_config) and ask first.
- To see how delegated work went, read the agent's thread (list_memory_messages) or its traces, and
  diagnose a failure with list_failing_runs and inspect_failure.`;

/** A thread's team snapshot as kept on the thread, with the project the team belongs to. */
interface TeamSnapshot {
  projectId: string;
  takenAt: string;
  text: string;
}

/** The part of Mastra Code's request context that names the thread and keeps its settings. */
interface ThreadContext {
  threadId?: string | null;
  getThreadSetting?: (key: string) => Promise<unknown>;
  setThreadSetting?: (setting: { key: string; value: unknown }) => Promise<void>;
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const names = (label: string, list: string[]) => {
  if (list.length === 0) return '';
  const shown = list.slice(0, MAX_NAMES).join(', ');
  return ` ${label}: ${shown}${list.length > MAX_NAMES ? `, and ${list.length - MAX_NAMES} more` : ''}.`;
};

/**
 * The project's managed agents as of now, for a thread to keep. With `movedFrom`, the thread started
 * in that other project and has just been opened in this one.
 */
export async function takeTeamSnapshot(
  project: MastraProject,
  projectId: string,
  options: { now?: Date; movedFrom?: string } = {},
): Promise<TeamSnapshot> {
  const agents = Object.entries(await project.listAgents());
  const takenAt = (options.now ?? new Date()).toISOString();
  const when = options.movedFrom
    ? `when this thread was opened in project \`${projectId}\` (${takenAt}). The thread started in project \`${options.movedFrom}\`; earlier messages about its agents, threads or runs are about that project, while your Platform tools act on this one`
    : `when this thread started (${takenAt})`;
  const heading = `Team snapshot: the project's managed agents ${when}. Call list_agents when one you need is missing here, or the person mentions changes.`;
  const snapshot = (text: string) => ({ projectId, takenAt, text: `${heading}\n${text}` });
  if (agents.length === 0) return snapshot('The project has no managed agents yet.');
  const lines = agents.slice(0, MAX_AGENTS).map(([id, agent]) => {
    const description = agent.description?.trim() ? oneLine(agent.description, MAX_DESCRIPTION) : 'No description.';
    const model = agent.provider && agent.modelId ? ` Model: ${agent.provider}/${agent.modelId}.` : '';
    return (
      `- ${oneLine(agent.name || id, 80)} (\`${id}\`): ${description.replace(/[^.!?…]$/, '$&.')}${model}` +
      names('Tools', Object.keys(agent.tools ?? {})) +
      names(
        'Skills',
        (agent.skills ?? []).map(skill => skill.name),
      ) +
      names(
        'Calls agents',
        Object.values(agent.agents ?? {}).map(sub => sub.name),
      )
    );
  });
  if (agents.length > MAX_AGENTS) lines.push(`- and ${agents.length - MAX_AGENTS} more; list_agents has them all.`);
  return snapshot(lines.join('\n'));
}

const isSnapshot = (value: unknown): value is TeamSnapshot =>
  !!value &&
  typeof (value as TeamSnapshot).projectId === 'string' &&
  typeof (value as TeamSnapshot).text === 'string' &&
  typeof (value as TeamSnapshot).takenAt === 'string';

/**
 * Mastra Code's host instructions for the Workstation: `base` (its Platform tools), how to act as the
 * team's operator, and a snapshot of the team of project `projectId` taken the first time a thread
 * asks and kept on the thread, so the thread sees one team for its whole life, across restarts, and
 * its prompt stays the same from turn to turn. A thread opened in another project than the one its
 * snapshot is of gets this project's team, and is told it moved. A thread started before the team
 * could be read tries again on its next turn.
 */
export function operatorInstructions(project: MastraProject, projectId: string, base: string) {
  const snapshots = new Map<string, Promise<TeamSnapshot | string>>();

  const snapshotFor = (context: ThreadContext | undefined): Promise<TeamSnapshot | string> => {
    const threadId = context?.threadId;
    const read = async (): Promise<TeamSnapshot | string> => {
      const kept = await context?.getThreadSetting?.(TEAM_SNAPSHOT_SETTING).catch(() => undefined);
      if (isSnapshot(kept) && kept.projectId === projectId) return kept;
      try {
        const movedFrom = isSnapshot(kept) ? kept.projectId : undefined;
        const snapshot = await takeTeamSnapshot(project, projectId, movedFrom ? { movedFrom } : {});
        if (threadId) await context?.setThreadSetting?.({ key: TEAM_SNAPSHOT_SETTING, value: snapshot });
        return snapshot;
      } catch (error) {
        if (threadId) snapshots.delete(threadId);
        return `Team snapshot: the project's managed agents couldn't be read when this thread started (${describeError(error)}). Call list_agents to see them.`;
      }
    };
    if (!threadId) return read();
    let snapshot = snapshots.get(threadId);
    if (!snapshot) snapshots.set(threadId, (snapshot = read()));
    return snapshot;
  };

  return async ({ requestContext }: { requestContext: { get(key: string): unknown } }): Promise<string> => {
    const snapshot = await snapshotFor(requestContext.get('controller') as ThreadContext | undefined);
    return [base, OPERATOR_INSTRUCTIONS, typeof snapshot === 'string' ? snapshot : snapshot.text].join('\n\n');
  };
}
