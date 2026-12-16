// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createPlatformProxy } from '../../runtime/platform-proxy.js';
import type { ProviderToolsOptions } from '../../toolset.js';
import { applyToolFilter } from '../../toolset.js';
import { executeWqlQueryTool } from './tools/execute-wql-query.js';
import { getCustomObjectDefinitionTool } from './tools/get-custom-object-definition.js';
import { getJobRequisitionTool } from './tools/get-job-requisition.js';
import { getOrganizationTool } from './tools/get-organization.js';
import { getSupervisoryOrganizationTool } from './tools/get-supervisory-organization.js';
import { getTimeOffDetailTool } from './tools/get-time-off-detail.js';
import { getWorkerCompensationTool } from './tools/get-worker-compensation.js';
import { getWorkerTool } from './tools/get-worker.js';
import { listJobRequisitionsTool } from './tools/list-job-requisitions.js';
import { listOrganizationsTool } from './tools/list-organizations.js';
import { listSupervisoryOrganizationsTool } from './tools/list-supervisory-organizations.js';
import { listWorkerAbsenceBalancesTool } from './tools/list-worker-absence-balances.js';
import { listWorkerTimeOffTool } from './tools/list-worker-time-off.js';
import { listWorkersTool } from './tools/list-workers.js';
import { submitTimeOffRequestTool } from './tools/submit-time-off-request.js';

export function createWorkdayOauthTools(options?: ProviderToolsOptions) {
  const platformProxy = createPlatformProxy({ connectionId: options?.connectionId, client: options?.client });
  const tools = {
    workday_oauth_execute_wql_query: executeWqlQueryTool(platformProxy),
    workday_oauth_get_custom_object_definition: getCustomObjectDefinitionTool(platformProxy),
    workday_oauth_get_job_requisition: getJobRequisitionTool(platformProxy),
    workday_oauth_get_organization: getOrganizationTool(platformProxy),
    workday_oauth_get_supervisory_organization: getSupervisoryOrganizationTool(platformProxy),
    workday_oauth_get_time_off_detail: getTimeOffDetailTool(platformProxy),
    workday_oauth_get_worker_compensation: getWorkerCompensationTool(platformProxy),
    workday_oauth_get_worker: getWorkerTool(platformProxy),
    workday_oauth_list_job_requisitions: listJobRequisitionsTool(platformProxy),
    workday_oauth_list_organizations: listOrganizationsTool(platformProxy),
    workday_oauth_list_supervisory_organizations: listSupervisoryOrganizationsTool(platformProxy),
    workday_oauth_list_worker_absence_balances: listWorkerAbsenceBalancesTool(platformProxy),
    workday_oauth_list_worker_time_off: listWorkerTimeOffTool(platformProxy),
    workday_oauth_list_workers: listWorkersTool(platformProxy),
    workday_oauth_submit_time_off_request: submitTimeOffRequestTool(platformProxy),
  };
  return applyToolFilter(tools, { allowTools: options?.allowTools, disallowTools: options?.disallowTools });
}
