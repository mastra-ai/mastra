import type { IntegrationTools } from '../integrations/base.js';
import { createFactoryApprovalTools } from './approval-tools.js';
import type { FactoryApprovalToolDependencies } from './approval-tools.js';
import { createAuditEventsTool } from './audit-events-tool.js';
import type { FactoryAuditToolDependencies } from './audit-events-tool.js';
import { createFactoryMessagingTools } from './messaging-tools.js';
import type { FactoryMessagingToolDependencies } from './messaging-tools.js';
import { createFactoryReadTools } from './read-tools.js';
import type { FactoryReadToolDependencies } from './read-tools.js';
import type { FactoryToolScope } from './scope.js';
import { createFactorySessionTools } from './session-tools.js';
import type { FactorySessionToolDependencies } from './session-tools.js';
import { SHOW_IMAGE_TOOL_NAME, createShowImageTool } from './show-image-tool.js';
import { createFactoryWorkItemTools } from './work-item-tools.js';
import type { FactoryWorkItemToolDependencies } from './work-item-tools.js';

export { FACTORY_TOOLS_WITHOUT_APPROVAL, applyFactoryToolPermissions } from './permissions.js';
export { FACTORY_INTERACTIVE_KEY, resolveFactoryToolScope } from './scope.js';
export type { FactoryToolScope } from './scope.js';

/** Storage and services the Factory tools act through. */
export type FactoryToolDependencies = FactoryReadToolDependencies &
  FactoryAuditToolDependencies &
  FactoryWorkItemToolDependencies &
  FactoryMessagingToolDependencies &
  FactorySessionToolDependencies &
  FactoryApprovalToolDependencies;

export interface CreateFactoryToolsOptions {
  scope: FactoryToolScope;
  deps: FactoryToolDependencies;
}

/**
 * The Factory toolset for a resolved scope. Tools take scope and storage by
 * closure and never read the request context, so a non-session transport
 * (an MCP server) can mount the same set with a scope it resolved itself.
 *
 * Worker and side sessions only answer messages and show images. User sessions get every tool
 * on every turn. Turns nobody signed in started (notification wakes, webhooks,
 * dispatcher notices) carry text other people wrote, so each tool limits what
 * it does on them itself: approvals, proposals and muting
 * side sessions need a person, moves run as an agent, model switches reach
 * only this session and its side sessions, and starts are side sessions only.
 */
export function createFactoryTools({ scope, deps }: CreateFactoryToolsOptions): IntegrationTools {
  const everySessionTools = {
    ...createFactoryMessagingTools(scope, deps),
    [SHOW_IMAGE_TOOL_NAME]: createShowImageTool(),
  };
  if (scope.kind !== 'user') return everySessionTools;
  return {
    ...createFactoryReadTools(scope, deps),
    factory_list_audit_events: createAuditEventsTool(scope, deps),
    ...everySessionTools,
    ...createFactoryWorkItemTools(scope, deps),
    ...createFactorySessionTools(scope, deps),
    ...createFactoryApprovalTools(scope, deps),
  };
}
