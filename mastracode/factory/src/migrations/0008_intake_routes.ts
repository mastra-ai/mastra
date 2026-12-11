import type { FactoryStorageOps } from '@mastra/core/storage';
import { ensureIntakeRoutesWith, intakeRoutesDue } from '../storage/domains/boards/base.js';
import type { StoredBoardScope } from '../storage/domains/boards/base.js';
import {
  FACTORY_BOARD_PHASES_SCHEMA,
  FACTORY_BOARDS_SCHEMA,
  FACTORY_INTAKE_DECISIONS_SCHEMA,
  FACTORY_INTAKE_ROUTE_LOCKS_SCHEMA,
  FACTORY_INTAKE_ROUTES_SCHEMA,
} from '../storage/domains/boards/schemas.js';
import { FACTORY_PROJECTS_SCHEMA } from '../storage/domains/projects/base.js';
import { defineMigration } from './define.js';
import type { FactoryMigrationContext } from './define.js';

/**
 * Whether the project still exists, locking its row so a deletion waits for this transaction or
 * this one sees it gone: a project deleted after the run listed it gets no lock row or routes.
 */
async function lockProject(ops: FactoryStorageOps, scope: StoredBoardScope): Promise<boolean> {
  const where = { org_id: scope.orgId, id: scope.factoryProjectId };
  return (await ops.updateMany(FACTORY_PROJECTS_SCHEMA.name, where, { org_id: scope.orgId })) === 1;
}

function scopeOf(ctx: Pick<FactoryMigrationContext, 'target'>): StoredBoardScope {
  if (ctx.target.scope !== 'project') throw new Error('Intake route migrations run per project.');
  return { orgId: ctx.target.orgId, factoryProjectId: ctx.target.factoryProjectId };
}

/**
 * Brings each project's intake routes up to date: the stored-route migrations
 * (`pull-request-trust-conditions`, `pull-request-close-working`, `retire-join-routes`) and the
 * default routes the project hasn't had yet, in one transaction as the route read does it. Both
 * take the project's route lock and record what they did on its lock row, so whichever runs first
 * changes the routes and the other finds nothing to do. A project without a lock row gets one, and
 * the current routes, as its first read would give it.
 */
export default defineMigration({
  id: '0008_intake_routes',
  kind: 'data',
  scope: 'project',
  rollout: { stage: 'expand' },
  // The trust conditions read each board's resting phases from the stored boards.
  prerequisites: ['0007_work_build_hand_off'],
  estimates: 'projects',
  uses: [
    FACTORY_PROJECTS_SCHEMA,
    FACTORY_INTAKE_ROUTE_LOCKS_SCHEMA,
    FACTORY_INTAKE_ROUTES_SCHEMA,
    FACTORY_INTAKE_DECISIONS_SCHEMA,
    FACTORY_BOARDS_SCHEMA,
    FACTORY_BOARD_PHASES_SCHEMA,
  ],
  async batch(ctx) {
    const scope = scopeOf(ctx);
    if (!(await lockProject(ctx.ops, scope))) return null;
    if (await intakeRoutesDue(ctx.ops, scope)) await ensureIntakeRoutesWith(ctx.ops, scope);
    return null;
  },
  async residual(ctx) {
    const scope = scopeOf(ctx);
    const where = { org_id: scope.orgId, id: scope.factoryProjectId };
    if (!(await ctx.ops.findOne(FACTORY_PROJECTS_SCHEMA.name, where))) return 0;
    return (await intakeRoutesDue(ctx.ops, scope)) ? 1 : 0;
  },
});
