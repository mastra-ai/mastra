import { boardAgentSchema } from '@internal/factory-contract';
import type { BoardAgent } from '@internal/factory-contract';
import { z } from 'zod';

import { isAgentId } from '../rules/validation.js';
import { FACTORY_AGENT_ID } from './define-board.js';
import type { BoardRegistry } from './registry.js';

export type { BoardAgent };

/** What a phase may name when the host declares nothing: Factory's own agent. */
export const FACTORY_AGENTS: readonly BoardAgent[] = Object.freeze([Object.freeze({ id: FACTORY_AGENT_ID })]);

/**
 * Check `MastraFactory({ agents })` and return every agent a phase may name: Factory's code
 * agent, then the host's. Only an agent's id and name are kept, and listing the code agent only
 * names it. Its own result passes unchanged, so the checked list can be handed on.
 */
export function assertFactoryAgents(agents: unknown): readonly BoardAgent[] {
  if (agents === undefined) return FACTORY_AGENTS;
  const parsed = z.array(boardAgentSchema).safeParse(agents);
  if (!parsed.success) throw new Error("MastraFactory: 'agents' must be an array of agents with an id.");
  const declared = new Map(FACTORY_AGENTS.map(agent => [agent.id, agent]));
  const listed = new Set<string>();
  for (const agent of parsed.data) {
    if (!isAgentId(agent.id)) throw new Error(`MastraFactory: '${agent.id}' in 'agents' is not an agent id.`);
    if (listed.has(agent.id)) throw new Error(`MastraFactory: duplicate agent id '${agent.id}' in 'agents'.`);
    listed.add(agent.id);
    declared.set(agent.id, agent);
  }
  return Object.freeze([...declared.values()]);
}

/**
 * Problems with the agents board phases name in `runner.agentId`, found when the board is
 * written or loaded instead of when a card's run sits unclaimed: Factory never runs another
 * agent's phase itself, so a phase naming an agent no host runs would start nothing.
 */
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
