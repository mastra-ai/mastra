// AUTO-GENERATED from NangoHQ/integration-templates @ bb789a55bfcf — do not edit by hand.
import { createPlatformProxy } from '../../runtime/platform-proxy.js';
import type { ProviderToolsOptions } from '../../toolset.js';
import { applyToolFilter } from '../../toolset.js';
import { addCallUsersAccessTool } from './tools/add-call-users-access.js';
import { askEntityTool } from './tools/ask-entity.js';
import { assignProspectsCoolOffOverrideTool } from './tools/assign-prospects-cool-off-override.js';
import { createMeetingTool } from './tools/create-meeting.js';
import { createPermissionProfileTool } from './tools/create-permission-profile.js';
import { deleteCrmIntegrationTool } from './tools/delete-crm-integration.js';
import { deleteDataForEmailTool } from './tools/delete-data-for-email.js';
import { deleteDataForPhoneTool } from './tools/delete-data-for-phone.js';
import { deleteMeetingTool } from './tools/delete-meeting.js';
import { fetchCallExtensiveDataTool } from './tools/fetch-call-extensive-data.js';
import { fetchCallTranscriptsTool } from './tools/fetch-call-transcripts.js';
import { getBulkAssignmentResultsTool } from './tools/get-bulk-assignment-results.js';
import { getCallMediaTool } from './tools/get-call-media.js';
import { getCallTranscriptTool } from './tools/get-call-transcript.js';
import { getCallUsersAccessTool } from './tools/get-call-users-access.js';
import { getCallTool } from './tools/get-call.js';
import { getCoachingMetricsTool } from './tools/get-coaching-metrics.js';
import { getCrmEntitiesTool } from './tools/get-crm-entities.js';
import { getCrmEntitySchemaTool } from './tools/get-crm-entity-schema.js';
import { getCrmRequestStatusTool } from './tools/get-crm-request-status.js';
import { getDataForEmailTool } from './tools/get-data-for-email.js';
import { getDataForPhoneTool } from './tools/get-data-for-phone.js';
import { getEntityBriefTool } from './tools/get-entity-brief.js';
import { getFlowStepsTool } from './tools/get-flow-steps.js';
import { getIntegrationSettingsTool } from './tools/get-integration-settings.js';
import { getLogsTool } from './tools/get-logs.js';
import { getMeetingIntegrationStatusTool } from './tools/get-meeting-integration-status.js';
import { getPermissionProfileTool } from './tools/get-permission-profile.js';
import { getScorecardTool } from './tools/get-scorecard.js';
import { getStatsActivityAggregateByPeriodTool } from './tools/get-stats-activity-aggregate-by-period.js';
import { getStatsActivityAggregateTool } from './tools/get-stats-activity-aggregate.js';
import { getStatsActivityDayByDayTool } from './tools/get-stats-activity-day-by-day.js';
import { getStatsActivityScorecardsTool } from './tools/get-stats-activity-scorecards.js';
import { getStatsInteractionTool } from './tools/get-stats-interaction.js';
import { getTrackerTool } from './tools/get-tracker.js';
import { getUserSettingsHistoryTool } from './tools/get-user-settings-history.js';
import { getUserTool } from './tools/get-user.js';
import { getWorkspaceTool } from './tools/get-workspace.js';
import { listCallOutcomesTool } from './tools/list-call-outcomes.js';
import { listCallTranscriptsTool } from './tools/list-call-transcripts.js';
import { listCallsTool } from './tools/list-calls.js';
import { listFlowFoldersTool } from './tools/list-flow-folders.js';
import { listFlowProspectsTool } from './tools/list-flow-prospects.js';
import { listFlowsTool } from './tools/list-flows.js';
import { listLibraryFoldersTool } from './tools/list-library-folders.js';
import { listPermissionProfileUsersTool } from './tools/list-permission-profile-users.js';
import { listPermissionProfilesTool } from './tools/list-permission-profiles.js';
import { listScorecardsTool } from './tools/list-scorecards.js';
import { listTasksTool } from './tools/list-tasks.js';
import { listTrackersTool } from './tools/list-trackers.js';
import { listUsersTool } from './tools/list-users.js';
import { listWorkspacesTool } from './tools/list-workspaces.js';
import { postDigitalInteractionTool } from './tools/post-digital-interaction.js';
import { registerCrmIntegrationTool } from './tools/register-crm-integration.js';
import { removeCallUsersAccessTool } from './tools/remove-call-users-access.js';
import { removeProspectsFromFlowTool } from './tools/remove-prospects-from-flow.js';
import { unassignFlowByCrmIdTool } from './tools/unassign-flow-by-crm-id.js';
import { updateIntegrationSettingsTool } from './tools/update-integration-settings.js';
import { updateMeetingTool } from './tools/update-meeting.js';
import { updatePermissionProfileTool } from './tools/update-permission-profile.js';
import { updateTaskTool } from './tools/update-task.js';
import { uploadCallTool } from './tools/upload-call.js';
import { uploadCrmEntitiesTool } from './tools/upload-crm-entities.js';
import { uploadCrmEntitySchemaTool } from './tools/upload-crm-entity-schema.js';

export function createGongTools(options?: ProviderToolsOptions) {
  const platformProxy = createPlatformProxy({ connectionId: options?.connectionId, client: options?.client });
  const tools = {
    gong_add_call_users_access: addCallUsersAccessTool(platformProxy),
    gong_ask_entity: askEntityTool(platformProxy),
    gong_assign_prospects_cool_off_override: assignProspectsCoolOffOverrideTool(platformProxy),
    gong_create_meeting: createMeetingTool(platformProxy),
    gong_create_permission_profile: createPermissionProfileTool(platformProxy),
    gong_delete_crm_integration: deleteCrmIntegrationTool(platformProxy),
    gong_delete_data_for_email: deleteDataForEmailTool(platformProxy),
    gong_delete_data_for_phone: deleteDataForPhoneTool(platformProxy),
    gong_delete_meeting: deleteMeetingTool(platformProxy),
    gong_fetch_call_extensive_data: fetchCallExtensiveDataTool(platformProxy),
    gong_fetch_call_transcripts: fetchCallTranscriptsTool(platformProxy),
    gong_get_bulk_assignment_results: getBulkAssignmentResultsTool(platformProxy),
    gong_get_call_media: getCallMediaTool(platformProxy),
    gong_get_call_transcript: getCallTranscriptTool(platformProxy),
    gong_get_call_users_access: getCallUsersAccessTool(platformProxy),
    gong_get_call: getCallTool(platformProxy),
    gong_get_coaching_metrics: getCoachingMetricsTool(platformProxy),
    gong_get_crm_entities: getCrmEntitiesTool(platformProxy),
    gong_get_crm_entity_schema: getCrmEntitySchemaTool(platformProxy),
    gong_get_crm_request_status: getCrmRequestStatusTool(platformProxy),
    gong_get_data_for_email: getDataForEmailTool(platformProxy),
    gong_get_data_for_phone: getDataForPhoneTool(platformProxy),
    gong_get_entity_brief: getEntityBriefTool(platformProxy),
    gong_get_flow_steps: getFlowStepsTool(platformProxy),
    gong_get_integration_settings: getIntegrationSettingsTool(platformProxy),
    gong_get_logs: getLogsTool(platformProxy),
    gong_get_meeting_integration_status: getMeetingIntegrationStatusTool(platformProxy),
    gong_get_permission_profile: getPermissionProfileTool(platformProxy),
    gong_get_scorecard: getScorecardTool(platformProxy),
    gong_get_stats_activity_aggregate_by_period: getStatsActivityAggregateByPeriodTool(platformProxy),
    gong_get_stats_activity_aggregate: getStatsActivityAggregateTool(platformProxy),
    gong_get_stats_activity_day_by_day: getStatsActivityDayByDayTool(platformProxy),
    gong_get_stats_activity_scorecards: getStatsActivityScorecardsTool(platformProxy),
    gong_get_stats_interaction: getStatsInteractionTool(platformProxy),
    gong_get_tracker: getTrackerTool(platformProxy),
    gong_get_user_settings_history: getUserSettingsHistoryTool(platformProxy),
    gong_get_user: getUserTool(platformProxy),
    gong_get_workspace: getWorkspaceTool(platformProxy),
    gong_list_call_outcomes: listCallOutcomesTool(platformProxy),
    gong_list_call_transcripts: listCallTranscriptsTool(platformProxy),
    gong_list_calls: listCallsTool(platformProxy),
    gong_list_flow_folders: listFlowFoldersTool(platformProxy),
    gong_list_flow_prospects: listFlowProspectsTool(platformProxy),
    gong_list_flows: listFlowsTool(platformProxy),
    gong_list_library_folders: listLibraryFoldersTool(platformProxy),
    gong_list_permission_profile_users: listPermissionProfileUsersTool(platformProxy),
    gong_list_permission_profiles: listPermissionProfilesTool(platformProxy),
    gong_list_scorecards: listScorecardsTool(platformProxy),
    gong_list_tasks: listTasksTool(platformProxy),
    gong_list_trackers: listTrackersTool(platformProxy),
    gong_list_users: listUsersTool(platformProxy),
    gong_list_workspaces: listWorkspacesTool(platformProxy),
    gong_post_digital_interaction: postDigitalInteractionTool(platformProxy),
    gong_register_crm_integration: registerCrmIntegrationTool(platformProxy),
    gong_remove_call_users_access: removeCallUsersAccessTool(platformProxy),
    gong_remove_prospects_from_flow: removeProspectsFromFlowTool(platformProxy),
    gong_unassign_flow_by_crm_id: unassignFlowByCrmIdTool(platformProxy),
    gong_update_integration_settings: updateIntegrationSettingsTool(platformProxy),
    gong_update_meeting: updateMeetingTool(platformProxy),
    gong_update_permission_profile: updatePermissionProfileTool(platformProxy),
    gong_update_task: updateTaskTool(platformProxy),
    gong_upload_call: uploadCallTool(platformProxy),
    gong_upload_crm_entities: uploadCrmEntitiesTool(platformProxy),
    gong_upload_crm_entity_schema: uploadCrmEntitySchemaTool(platformProxy),
  };
  return applyToolFilter(tools, { allowTools: options?.allowTools, disallowTools: options?.disallowTools });
}
