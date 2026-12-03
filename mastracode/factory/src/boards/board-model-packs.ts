import { isDeepStrictEqual } from 'node:util';

import { defaultModelPack } from '@internal/factory-contract';
import type { BoardModelPack, ModelPackSet } from '@internal/factory-contract';

import { phaseModelPackSet } from '../storage/domains/projects/base.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import { FACTORY_AGENT_ID } from './define-board.js';
import type { ProjectModelPacks } from './project-boards.js';
import type { BoardRegistry } from './registry.js';

/** The model packs a project's phases may name, with their models, and the one a phase naming none runs on. */
export interface BoardModelPacks {
  readonly modelPacks: readonly BoardModelPack[];
  readonly defaultModelPackId: string | null;
}

/**
 * What a board shows of a pack set: each pack with its models, so the phase picker shows what a pack
 * runs. A phase still names a pack by id. A project whose runs share no set offers an empty list, so
 * null stays for a host that serves no phase models.
 */
export function boardModelPacksOf(set: ModelPackSet | null): BoardModelPacks {
  if (!set) return { modelPacks: [], defaultModelPackId: null };
  return {
    modelPacks: set.modelPacks.map(({ id, name, models }) => ({
      id,
      name,
      models: models.map(({ modelId, thinkingLevel }) => ({ modelId, thinkingLevel })),
    })),
    defaultModelPackId: defaultModelPack(set)?.id ?? null,
  };
}

export function sameBoardModelPacks(a: BoardModelPacks | null, b: BoardModelPacks | null): boolean {
  return isDeepStrictEqual(a, b);
}

/**
 * The working phases that name a pack outside `packs`. A phase on a single model is not checked against
 * a catalog, since which models exist is the provider's to say. It is flagged only where the project
 * shares no packs or the host serves none (`packs` null): its runs follow no phase model there. A phase another
 * agent works is skipped: its runs ignore the model, which stays stored for a switch back to the code agent.
 */
export function findBoardModelPackProblems(boards: BoardRegistry, packs: BoardModelPacks | null): string[] {
  const known = new Set(packs?.modelPacks.map(pack => pack.id));
  const problems: string[] = [];
  for (const [boardId, board] of boards) {
    for (const [phaseId, phase] of Object.entries(board.phases)) {
      if (phase.kind !== 'working' || (phase.runner.agentId ?? FACTORY_AGENT_ID) !== FACTORY_AGENT_ID) continue;
      const model = phase.runner.model;
      if (model?.kind === 'model' && known.size === 0) {
        problems.push(
          `Board '${boardId}' phase '${phaseId}' names model '${model.modelId}', but this project shares no model packs for its phases: its runs ignore it.`,
        );
      }
      if (model?.kind !== 'pack' || known.has(model.packId)) continue;
      problems.push(
        `Board '${boardId}' phase '${phaseId}' names model pack '${model.packId}', which this project doesn't have: its runs use the default pack.`,
      );
    }
  }
  return problems;
}

/** Reads the pack set each project's phases name their pack in, for its boards. */
export function projectModelPacksOf(projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>): ProjectModelPacks {
  return {
    get: async scope => {
      await projects.ensureReady();
      const project = await projects.get({ orgId: scope.orgId, id: scope.factoryProjectId });
      return project ? phaseModelPackSet(project) : null;
    },
  };
}
