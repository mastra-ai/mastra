// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createPlatformProxy } from '../../runtime/platform-proxy.js';
import type { ProviderToolsOptions } from '../../toolset.js';
import { applyToolFilter } from '../../toolset.js';
import { compositeBatchRequestTool } from './tools/composite-batch-request.js';
import { compositeGraphRequestTool } from './tools/composite-graph-request.js';
import { compositeRequestTool } from './tools/composite-request.js';
import { createRecordTool } from './tools/create-record.js';
import { createSobjectCollectionTool } from './tools/create-sobject-collection.js';
import { deleteRecordTool } from './tools/delete-record.js';
import { deleteSobjectCollectionTool } from './tools/delete-sobject-collection.js';
import { describeGlobalTool } from './tools/describe-global.js';
import { describeSobjectTool } from './tools/describe-sobject.js';
import { getCurrentUserTool } from './tools/get-current-user.js';
import { getLimitsTool } from './tools/get-limits.js';
import { getQuickActionDefaultsTool } from './tools/get-quick-action-defaults.js';
import { getRecordByExternalIdTool } from './tools/get-record-by-external-id.js';
import { getRecordTool } from './tools/get-record.js';
import { getSobjectBasicInfoTool } from './tools/get-sobject-basic-info.js';
import { listAvailableResourcesTool } from './tools/list-available-resources.js';
import { listQuickActionsTool } from './tools/list-quick-actions.js';
import { listRecentItemsTool } from './tools/list-recent-items.js';
import { parameterizedSearchRecordsTool } from './tools/parameterized-search-records.js';
import { queryAllRecordsTool } from './tools/query-all-records.js';
import { queryRecordsTool } from './tools/query-records.js';
import { retrieveQueryMoreTool } from './tools/retrieve-query-more.js';
import { searchRecordsTool } from './tools/search-records.js';
import { updateRecordByExternalIdTool } from './tools/update-record-by-external-id.js';
import { updateRecordTool } from './tools/update-record.js';
import { updateSobjectCollectionTool } from './tools/update-sobject-collection.js';
import { upsertRecordTool } from './tools/upsert-record.js';
import { upsertSobjectCollectionTool } from './tools/upsert-sobject-collection.js';

export function createSalesforceTools(options?: ProviderToolsOptions) {
  const platformProxy = createPlatformProxy({ connectionId: options?.connectionId, client: options?.client });
  const tools = {
    salesforce_composite_batch_request: compositeBatchRequestTool(platformProxy),
    salesforce_composite_graph_request: compositeGraphRequestTool(platformProxy),
    salesforce_composite_request: compositeRequestTool(platformProxy),
    salesforce_create_record: createRecordTool(platformProxy),
    salesforce_create_sobject_collection: createSobjectCollectionTool(platformProxy),
    salesforce_delete_record: deleteRecordTool(platformProxy),
    salesforce_delete_sobject_collection: deleteSobjectCollectionTool(platformProxy),
    salesforce_describe_global: describeGlobalTool(platformProxy),
    salesforce_describe_sobject: describeSobjectTool(platformProxy),
    salesforce_get_current_user: getCurrentUserTool(platformProxy),
    salesforce_get_limits: getLimitsTool(platformProxy),
    salesforce_get_quick_action_defaults: getQuickActionDefaultsTool(platformProxy),
    salesforce_get_record_by_external_id: getRecordByExternalIdTool(platformProxy),
    salesforce_get_record: getRecordTool(platformProxy),
    salesforce_get_sobject_basic_info: getSobjectBasicInfoTool(platformProxy),
    salesforce_list_available_resources: listAvailableResourcesTool(platformProxy),
    salesforce_list_quick_actions: listQuickActionsTool(platformProxy),
    salesforce_list_recent_items: listRecentItemsTool(platformProxy),
    salesforce_parameterized_search_records: parameterizedSearchRecordsTool(platformProxy),
    salesforce_query_all_records: queryAllRecordsTool(platformProxy),
    salesforce_query_records: queryRecordsTool(platformProxy),
    salesforce_retrieve_query_more: retrieveQueryMoreTool(platformProxy),
    salesforce_search_records: searchRecordsTool(platformProxy),
    salesforce_update_record_by_external_id: updateRecordByExternalIdTool(platformProxy),
    salesforce_update_record: updateRecordTool(platformProxy),
    salesforce_update_sobject_collection: updateSobjectCollectionTool(platformProxy),
    salesforce_upsert_record: upsertRecordTool(platformProxy),
    salesforce_upsert_sobject_collection: upsertSobjectCollectionTool(platformProxy),
  };
  return applyToolFilter(tools, { allowTools: options?.allowTools, disallowTools: options?.disallowTools });
}
