/**
 * The board catalog: each board a project has, its phases, and the agents and model packs a phase may name. Split
 * from the work-item routes so a host that serves the catalog alone needs only auth, the projects
 * domain, and the project's boards.
 */

import type { ApiRoute } from '@mastra/core/server';

import { operationRoute } from '../api/http.js';
import { defineOperation, json } from '../api/operation.js';
import type { FactoryOperation } from '../api/operation.js';
import { requireProject } from '../api/project.js';
import { FACTORY_AGENTS } from '../boards/board-agents.js';
import { phaseOutcomes } from '../boards/phase-outcomes.js';
import type { ProjectBoardSource, StoredBoardDetails } from '../boards/project-boards.js';
import type { FactoryProjectsStorage } from '../storage/domains/projects/base.js';
import type { RouteDependencies } from './route.js';
import { Route } from './route.js';

export interface BoardCatalogRoutesDeps extends RouteDependencies {
  projects: Pick<FactoryProjectsStorage, 'ensureReady' | 'get'>;
  boards: ProjectBoardSource;
}

export class BoardCatalogRoutes extends Route<BoardCatalogRoutesDeps> {
  operations(): FactoryOperation[] {
    return [
      defineOperation('boardCatalog', {
        access: 'read',
        effect: 'read',
        handle: async (input, ctx) => {
          const { orgId, userId, factoryProjectId } = await requireProject(this.deps.projects, input, ctx);
          const resolved = { orgId, userId, factoryProjectId };
          const project = this.deps.boards.describe
            ? await this.deps.boards.describe(resolved)
            : {
                registry: await this.deps.boards.load(resolved),
                details: undefined,
                problems: [],
                agents: FACTORY_AGENTS,
                modelPacks: null,
              };
          return json({
            boards: [...project.registry].map(([id, board]) => ({
              id,
              ...catalogDetails(project.details?.get(id)),
              name: board.name,
              title: board.name,
              ...(board.description !== undefined ? { description: board.description } : {}),
              ...(board.icon ? { icon: { ...board.icon } } : {}),
              initialPhase: board.initialPhase,
              phases: Object.entries(board.phases).map(([phaseId, phase]) => ({
                id: phaseId,
                name: phase.name,
                title: phase.name,
                ...(phase.description !== undefined ? { description: phase.description } : {}),
                ...(phase.icon ? { icon: { ...phase.icon } } : {}),
                kind: phase.kind,
                nextPhases: [...phase.nextPhases],
                ...(phase.kind === 'resting' && phase.resumeOnChild ? { resumeOnChild: phase.resumeOnChild } : {}),
                ...(phase.kind === 'working'
                  ? {
                      role: phase.runner.context,
                      context: phase.runner.context,
                      agentId: phase.runner.agentId,
                      ...(phase.runner.model ? { model: { ...phase.runner.model } } : {}),
                      ...(phase.runner.skill ? { skill: phase.runner.skill } : {}),
                      ...(phase.runner.goal ? { goal: { ...phase.runner.goal } } : {}),
                      autoStart: phase.autoStart === true,
                      ...(phase.autoStartWhen ? { autoStartWhen: phase.autoStartWhen } : {}),
                      ...(phase.exitTool
                        ? {
                            exitTool: {
                              id: phase.exitTool.id,
                              autoApprove: phase.exitTool.autoApprove,
                              ...(phase.exitTool.autoApproveWhen
                                ? { autoApproveWhen: phase.exitTool.autoApproveWhen }
                                : {}),
                              approved: phase.exitTool.approved,
                              ...(phase.exitTool.refused !== undefined ? { refused: phase.exitTool.refused } : {}),
                            },
                          }
                        : {}),
                      ...(phase.tools ? { tools: [...phase.tools] } : {}),
                      outcomes: phaseOutcomes(board, phaseId).map(({ key, label, to }) => ({ key, label, to })),
                    }
                  : {}),
                transitions: (board.transitions[phaseId] ?? []).map(({ outcome, to }) => ({ outcome, to })),
              })),
            })),
            ...(project.problems.length > 0 ? { problems: [...project.problems] } : {}),
            agents: [...project.agents],
            ...(project.modelPacks
              ? {
                  modelPacks: project.modelPacks.modelPacks.map(pack => ({
                    ...pack,
                    models: pack.models.map(model => ({ ...model })),
                  })),
                  defaultModelPackId: project.modelPacks.defaultModelPackId,
                }
              : {}),
          });
        },
      }),
    ];
  }

  routes(): ApiRoute[] {
    return this.operations().map(operation => operationRoute(operation, this.deps));
  }
}

function catalogDetails(details: StoredBoardDetails | undefined) {
  if (!details) return {};
  return {
    source: details.source,
    editable: details.editable,
    ...(details.problems.length > 0 ? { problems: details.problems } : {}),
  };
}
