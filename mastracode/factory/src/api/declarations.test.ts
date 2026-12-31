import { describe, expect, it } from 'vitest';

import { isAdminRequest, isReadRequest } from '../access.js';
import { buildAutomationRunRoutes } from '../routes/automation-runs.js';
import { BoardRoutes } from '../routes/boards.js';
import { ConfigRoutes } from '../routes/config.js';
import { FACTORY_ROUTE_CONTRACTS } from '../routes/contracts.js';
import type { FactoryRouteContractKey } from '../routes/contracts.js';
import { IntakeRouteRoutes } from '../routes/intake-routes.js';
import { IntakeRoutes } from '../routes/intake.js';
import { ProjectRoutes } from '../routes/projects.js';
import { SandboxEnvRoutes } from '../routes/sandbox-envs.js';
import { SkillRoutes } from '../routes/skills.js';
import { buildSourceControlSessionRoutes } from '../routes/source-control-sessions.js';
import { buildToolCatalogRoute } from '../routes/tool-catalog.js';
import { WorkItemRoutes } from '../routes/work-items.js';
import { operationOf } from './http.js';
import { contractToolName, createOperationTools } from './mcp.js';
import type { FactoryOperation } from './operation.js';

/** Every operation the Factory serves, from the route builders `factory.ts` uses. */
function servedOperations(): FactoryOperation[] {
  const workItems = {};
  const routes = [
    ...new ProjectRoutes({ auth: {}, projects: {}, sourceControl: {} } as never).routes(),
    ...new WorkItemRoutes({
      auth: {},
      audit: {},
      projects: {},
      workItems,
      queueHealth: {},
      liveSessions: {},
      projectSessions: async () => [],
      activeRuns: () => [],
    } as never).routes(),
    ...buildAutomationRunRoutes({ auth: {}, audit: {}, projects: {}, workItems, configVersion: 'test' } as never),
    ...new BoardRoutes({ auth: {}, audit: {}, projects: {}, workItems, storage: {}, boards: {} } as never).routes(),
    ...new SkillRoutes({ auth: {}, controllerId: 'code', controller: {}, overrides: {} } as never).routes(),
    ...new IntakeRouteRoutes({ auth: {}, audit: {}, projects: {}, storage: {}, boards: {} } as never).routes(),
    ...new SandboxEnvRoutes({ auth: {}, projects: {}, sandboxEnvs: {}, writable: true } as never).routes(),
    ...buildSourceControlSessionRoutes({ auth: {}, sourceControls: [] } as never),
    buildToolCatalogRoute({} as never, { builtins: () => [] }),
    ...new ConfigRoutes({ auth: {}, controller: {} } as never).routes(),
    ...new IntakeRoutes({ auth: {} } as never).routes(),
  ];
  return routes.flatMap(route => operationOf(route) ?? []);
}

/** The contract's path with every parameter filled, as the auth gate sees a request. */
function samplePath(path: string): string {
  return path.replace(/:\w+/g, 'x');
}

describe('operation declarations', () => {
  const operations = servedOperations();
  const keys = Object.keys(FACTORY_ROUTE_CONTRACTS) as FactoryRouteContractKey[];

  it('serves every contract by exactly one operation', () => {
    expect(keys).toHaveLength(94);
    for (const key of keys) {
      expect(
        operations.filter(operation => operation.key === key),
        key,
      ).toHaveLength(1);
    }
    expect(operations).toHaveLength(keys.length);
  });

  // The gate decides HTTP callers' access and the declaration decides MCP callers',
  // so they must agree: a viewer gets the same operations either way.
  it.each(keys)('%s declares the access the auth gate requires', key => {
    const operation = operations.find(candidate => candidate.key === key)!;
    const { method, path } = operation.contract;
    expect(operation.access === 'read', 'read access').toBe(isReadRequest(method, samplePath(path)));
    if (isAdminRequest(method, samplePath(path))) expect(operation.access).toBe('admin');
  });

  it.each(keys)('%s declares an effect its method allows', key => {
    const operation = operations.find(candidate => candidate.key === key)!;
    if (operation.contract.method === 'GET') expect(operation.effect).toBe('read');
    // A PATCH or PUT overwrites or clears what was saved, so it isn't additive either.
    if (['DELETE', 'PATCH', 'PUT'].includes(operation.contract.method)) expect(operation.effect).toBe('destructive');
  });

  // An overwrite that can't be undone must ask for confirmation in MCP clients.
  it('marks overwrites that lose what was there as destructive, and only deletes as safe to repeat', () => {
    const tools = createOperationTools({
      operations,
      factoryProjectId: 'project-1',
      access: 'admin',
      admin: true,
      context: () => ({}) as never,
    });
    // Overwrites that aren't PATCH or PUT, which the effect rule above can't see.
    for (const name of ['factory_board_replace', 'factory_skill_override_save', 'factory_project_sandbox_env_set']) {
      expect(tools[name]?.mcp?.annotations, name).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    }
    const offered = operations.filter(operation => tools[contractToolName(operation.key)]);
    expect(offered.some(operation => ['PATCH', 'PUT'].includes(operation.contract.method))).toBe(true);
    for (const operation of offered) {
      const { method } = operation.contract;
      const hints = tools[contractToolName(operation.key)]!.mcp?.annotations;
      if (['DELETE', 'PATCH', 'PUT'].includes(method))
        expect(hints, operation.key).toMatchObject({ destructiveHint: true });
      if (operation.effect !== 'read') expect(hints?.idempotentHint, operation.key).toBe(method === 'DELETE');
    }
  });
});
