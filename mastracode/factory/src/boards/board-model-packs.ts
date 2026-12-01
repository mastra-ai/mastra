import { defaultModelPack } from '@internal/factory-contract';
import type { BoardModelPack, ModelPackSet } from '@internal/factory-contract';

import { phaseModelPackSet } from '../storage/domains/projects/base.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { ProjectModelPacks } from './project-boards.js';
import type { BoardRegistry } from './registry.js';

/** The model packs a project's phases may name, and the one a phase naming none runs on. */
export interface BoardModelPacks {
  readonly modelPacks: readonly BoardModelPack[];
  readonly defaultModelPackId: string | null;
}

/**
 * What a board shows of a pack set. The board names packs: their models stay in the set. A project whose
 * runs share no set offers an empty list, so null stays for a host that serves no phase packs.
 */
export function boardModelPacksOf(set: ModelPackSet | null): BoardModelPacks {
  if (!set) return { modelPacks: [], defaultModelPackId: null };
  return {
    modelPacks: set.modelPacks.map(({ id, name }) => ({ id, name })),
    defaultModelPackId: defaultModelPack(set)?.id ?? null,
  };
}

export function sameBoardModelPacks(a: BoardModelPacks | null, b: BoardModelPacks | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.defaultModelPackId === b.defaultModelPackId &&
    a.modelPacks.length === b.modelPacks.length &&
    a.modelPacks.every((pack, i) => pack.id === b.modelPacks[i]?.id && pack.name === b.modelPacks[i]?.name)
  );
}

/** The working phases that name a pack outside `packs`; with no packs to name, every phase that names one. */
export function findBoardModelPackProblems(boards: BoardRegistry, packs: BoardModelPacks | null): string[] {
  const known = new Set(packs?.modelPacks.map(pack => pack.id));
  const problems: string[] = [];
  for (const [boardId, board] of boards) {
    for (const [phaseId, phase] of Object.entries(board.phases)) {
      const named = phase.kind === 'working' ? phase.runner.modelPackId : undefined;
      if (named === undefined || known.has(named)) continue;
      problems.push(
        `Board '${boardId}' phase '${phaseId}' names model pack '${named}', which this project doesn't have: its runs use the default pack.`,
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
