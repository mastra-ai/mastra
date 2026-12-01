import { boardAgentSchema } from '@internal/factory-contract';
import type { BoardAgent } from '@internal/factory-contract';
import { z } from 'zod';

import { isAgentId } from '../rules/validation.js';
import { FACTORY_AGENT_ID } from './define-board.js';
import type { BoardRegistry } from './registry.js';

export type { BoardAgent };

/** What a phase may name in a project with no agents of its own: Factory's code agent. */
export const FACTORY_AGENTS: readonly BoardAgent[] = Object.freeze([
  Object.freeze({ id: FACTORY_AGENT_ID, name: 'Code agent' }),
]);

/**
 * Checks the agents a host lists for a project and returns every agent the project's phases may
 * name: Factory's code agent, then the project's. Only an agent's id and name are kept, and
 * listing the code agent only renames it.
 */
export function boardAgentsOf(projectAgents: unknown): readonly BoardAgent[] {
  const parsed = z.array(boardAgentSchema).safeParse(projectAgents);
  if (!parsed.success) throw new Error('Project agents must be an array of agents with an id.');
  const agents = new Map(FACTORY_AGENTS.map(agent => [agent.id, agent]));
  const listed = new Set<string>();
  for (const agent of parsed.data) {
    if (!isAgentId(agent.id)) throw new Error(`Project agent '${agent.id}' is not an agent id.`);
    if (listed.has(agent.id)) throw new Error(`Project agent '${agent.id}' is listed twice.`);
    listed.add(agent.id);
    // A host that lists the code agent without a name leaves it the name Factory gives it.
    const name = agent.name ?? agents.get(agent.id)?.name;
    agents.set(agent.id, name === undefined ? { id: agent.id } : { id: agent.id, name });
  }
  return [...agents.values()];
}

export function sameBoardAgents(a: readonly BoardAgent[], b: readonly BoardAgent[]): boolean {
  return (
    a === b || (a.length === b.length && a.every((agent, i) => agent.id === b[i]?.id && agent.name === b[i]?.name))
  );
}

/** The working phases that run on an agent outside `agents`. */
export function findUnknownAgentPhases(
  boards: BoardRegistry,
  agents: readonly BoardAgent[],
): { boardId: string; phaseId: string; agentId: string }[] {
  const known = new Set(agents.map(agent => agent.id));
  const phases: { boardId: string; phaseId: string; agentId: string }[] = [];
  for (const [boardId, board] of boards) {
    for (const [phaseId, phase] of Object.entries(board.phases)) {
      if (phase.kind !== 'working' || known.has(phase.runner.agentId)) continue;
      phases.push({ boardId, phaseId, agentId: phase.runner.agentId });
    }
  }
  return phases;
}

export function findBoardAgentProblems(boards: BoardRegistry, agents: readonly BoardAgent[]): string[] {
  return findUnknownAgentPhases(boards, agents).map(
    ({ boardId, phaseId, agentId }) =>
      `Board '${boardId}' phase '${phaseId}' runs on agent '${agentId}', but this project has no such agent.`,
  );
}
