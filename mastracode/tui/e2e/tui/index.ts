import {
  abortEscapeDurableScenario,
  abortEscapeEventedScenario,
  abortEscapeOffScenario,
  abortFollowupScenario,
} from './abort-followup.js';
import { abortQueuedFollowupScenario } from './abort-queued-followup.js';
import { accountRotationScenario } from './account-rotation.js';
import { accountRoutingTargetedScenario } from './account-routing-targeted.js';
import { activeSignalFollowupScenario } from './active-signal-followup.js';
import { agentConnectionsCrossProjectScenario } from './agent-connections-cross-project.js';
import { agentConnectionsExpectedReplyWatchdogScenario } from './agent-connections-expected-reply-watchdog.js';
import { agentConnectionsNotificationSignalScenario } from './agent-connections-notification-signal.js';
import { agentConnectionsToolFlowScenario } from './agent-connections-tool-flow.js';
import { agentsMdAutoloadScenario } from './agents-md-autoload.js';
import { alwaysAllowRevokeScenario } from './always-allow-revoke.js';
import { apiKeyDeleteEnvScenario } from './api-key-delete-env.js';
import { apiKeyMultiProviderDeleteScenario } from './api-key-multi-provider-delete.js';
import { apiKeyPromptScenario } from './api-key-prompt.js';
import { apiKeyReopenStoredScenario } from './api-key-reopen-stored.js';
import { approvalOverlayFocusScenario } from './approval-overlay-focus.js';
import { askUserAdvancedPromptsScenario } from './ask-user-advanced-prompts.js';
import { askUserAnswerHoldsPromptScenario } from './ask-user-answer-holds-prompt.js';
import { askUserRecommendedOptionScenario } from './ask-user-recommended-option.js';
import { askUserTypedAbortScenario } from './ask-user-typed-abort.js';
import { autocompleteWrappingNavigationScenario } from './autocomplete-wrapping-navigation.js';
import { automatedChatUnixPubSubScenario } from './automated-chat-unix-pubsub.js';
import { automatedChatScenario } from './automated-chat.js';
import {
  backgroundAdoptionDeferredScenario,
  backgroundAdoptionAwaitedScenario,
  backgroundAdoptionCancelScenario,
  backgroundAdoptionFailureScenario,
} from './background-adoption.js';
import {
  backgroundPlaceholderOptInScenario,
  backgroundPlaceholderOptOutScenario,
} from './background-placeholder-opt-out.js';
import { backgroundSubagentsScenario } from './background-subagents.js';
import { backgroundToolsSettingsScenario } from './background-tools-settings.js';
import { bedrockModelDiscoveryScenario } from './bedrock-model-discovery.js';
import { branchCommandsScenario } from './branch-commands.js';
import { branchContextLongNameScenario } from './branch-context-long-name.js';
import { browserActivePendingStatusScenario } from './browser-active-pending-status.js';
import { browserModelPickerScenario } from './browser-model-picker.js';
import { browserProfileProviderMismatchScenario } from './browser-profile-provider-mismatch.js';
import { browserSettingsPersistenceScenario } from './browser-settings-persistence.js';
import { browserStartupRestoreScenario } from './browser-startup-restore.js';
import { browserStatusChatModelScenario } from './browser-status-chat-model.js';
import { browserStatusModelScenario } from './browser-status-model.js';
import { browserToggleAttachScenario } from './browser-toggle-attach.js';
import { browserToolUnavailableScenario } from './browser-tool-unavailable.js';
import { browserViewportScenario } from './browser-viewport.js';
import { browserWizardBrowserbaseScenario } from './browser-wizard-browserbase.js';
import { browserWizardExportScenario } from './browser-wizard-export.js';
import { browserbaseStartupRestoreScenario } from './browserbase-startup-restore.js';
import { clipboardImagePasteScenario } from './clipboard-image-paste.js';
import { codeModeNestedCallsScenario, codeModePausedCallsScenario } from './code-mode-nested-calls.js';
import { codexFastModelPickerScenario } from './codex-fast-model-picker.js';
import { commitAttributionPromptScenario } from './commit-attribution-prompt.js';
import { connectCommandScenario } from './connect-command.js';
import { controllerApiConfigScenario } from './controller-api-config.js';
import { crossAgentSettingsScenario } from './cross-agent-settings.js';
import { ctrlfQueuedCustomSlashScenario } from './ctrlf-queued-custom-slash.js';
import { ctrlfQueuedImageFollowupScenario } from './ctrlf-queued-image-followup.js';
import { customConfigDirScenario } from './custom-config-dir.js';
import { customPackImportOverwriteScenario } from './custom-pack-import-overwrite.js';
import { customPackImportRenameScenario } from './custom-pack-import-rename.js';
import { customPackRenameActiveScenario } from './custom-pack-rename-active.js';
import { customProviderDeleteScenario } from './custom-provider-delete.js';
import { customProviderEditShareImportScenario } from './custom-provider-edit-share-import.js';
import { customProviderEndpointChecksScenario } from './custom-provider-endpoint-checks.js';
import { customProviderHtmlErrorScenario } from './custom-provider-html-error.js';
import { customProviderManagementScenario } from './custom-provider-management.js';
import { customProviderModalValidationScenario } from './custom-provider-modal-validation.js';
import { customProviderModelSelectorScenario } from './custom-provider-model-selector.js';
import { customSlashCommandScenario } from './custom-slash-command.js';
import { debugLoggingScenario } from './debug-logging.js';
import { experimentalAgentDurableScenario, experimentalAgentEventedScenario } from './experimental-agent-runtime.js';
import { experimentalAgentSettingsScenario } from './experimental-agent-settings.js';
import { experimentalCodeModeRuntimeScenario, experimentalCodeModeSettingsScenario } from './experimental-code-mode.js';
import { factoryClientModeScenario } from './factory-client-mode.js';
import { fileAttachmentBlockedRetryScenario } from './file-attachment-blocked-retry.js';
import { fileAttachmentHistoryReloadScenario } from './file-attachment-history-reload.js';
import { fileAutocompleteScenario } from './file-autocomplete.js';
import { firstRunOnboardingScenario } from './first-run-onboarding.js';
import { gatewayWebSearchScenario } from './gateway-web-search.js';
import { githubSignalsCommandScenario } from './github-signals-command.js';
import { githubSignalsIncrementalScenario } from './github-signals-incremental.js';
import { githubSignalsLegacyUpgradeScenario } from './github-signals-legacy-upgrade.js';
import { githubSignalsMultiSubscribeScenario } from './github-signals-multi-subscribe.js';
import { githubSignalsNotificationReloadScenario } from './github-signals-notification-reload.js';
import { githubSignalsPollingInboxScenario } from './github-signals-polling-inbox.js';
import { githubSignalsToolMultiSubscribeScenario } from './github-signals-tool-multi-subscribe.js';
import { githubSignalsUnsubscribeReloadScenario } from './github-signals-unsubscribe-reload.js';
import { goalApiErrorStopsLoopScenario } from './goal-api-error-stops-loop.js';
import { goalDurationToolApprovalScenario } from './goal-duration-tool-approval.js';
import { goalFreshThreadPersistenceScenario } from './goal-fresh-thread-persistence.js';
import { goalJudgeEscLoadedScenario, goalJudgeEscUnloadedScenario } from './goal-judge-esc-pause.js';
import { goalJudgeOmModelIsolationScenario } from './goal-judge-om-model-isolation.js';
import { goalJudgeSingleRenderScenario } from './goal-judge-single-render.js';
import { goalMaxRunsEndsGoalScenario } from './goal-max-runs-ends-goal.js';
import { goalResumeSingleRenderScenario } from './goal-resume-single-render.js';
import { goalSurvivesNewThreadScenario } from './goal-survives-new-thread.js';
import { headlessMcpToolAvailabilityScenario } from './headless-mcp-tool-availability.js';
import { hiddenReasoningSingleLabelScenario } from './hidden-reasoning-single-label.js';
import {
  initialPromptResumeScenario,
  initialPromptScenario,
  initialPromptSkillScenario,
  tuiPromptResumeScenario,
} from './initial-prompt.js';
import { integrationCommandsScenario } from './integration-commands.js';
import { knowledgeBrowserScenario } from './knowledge-browser.js';
import { knowledgeSettingsScenario } from './knowledge-settings.js';
import { legacySettingsNoPromptScenario } from './legacy-settings-no-prompt.js';
import { legacySettingsUpgradeScenario } from './legacy-settings-upgrade.js';
import { legacyThreadModelRestoreScenario, savedThreadModelRestoreScenario } from './legacy-thread-model-restore.js';
import { lifecycleHooksConfiguredScenario } from './lifecycle-hooks-configured.js';
import { lifecycleHooksEventsScenario } from './lifecycle-hooks-events.js';
import { loginDialogMaskedInputScenario } from './login-dialog-masked-input.js';
import { loginKeepsOmAutoScenario } from './login-keeps-om-auto.js';
import { loginPreservesModelPackScenario } from './login-preserves-model-pack.js';
import { mcpDisableEnableScenario } from './mcp-disable-enable.js';
import { mcpHttpToolCallScenario } from './mcp-http-tool-call.js';
import { mcpLongRunningToolScenario } from './mcp-long-running-tool.js';
import { mcpOauthAuthenticateScenario } from './mcp-oauth-authenticate.js';
import { mcpOauthCancelScenario } from './mcp-oauth-cancel.js';
import { mcpOauthRegistrationScenario } from './mcp-oauth-registration.js';
import { mcpReloadConfigScenario } from './mcp-reload-config.js';
import { mcpSelectorReconnectScenario } from './mcp-selector-reconnect.js';
import { mcpServerConfigScenario } from './mcp-server-config.js';
import { mcpSkippedValidationScenario } from './mcp-skipped-validation.js';
import { missingEmbedderHeadlessScenario, missingEmbedderTuiScenario } from './missing-embedder.js';
import { modalAndShellScenario } from './modal-and-shell.js';
import { modeSwitchAppliesPackModelScenario } from './mode-switch-applies-pack-model.js';
import { modelPickerOrderScenario } from './model-picker-order.js';
import { modelSearchScenario } from './model-search.js';
import { modelSelectionApiKeyPromptScenario } from './model-selection-api-key-prompt.js';
import { modelSelectionCancelEnvScenario } from './model-selection-cancel-env.js';
import { modelsPackActivationPersistenceScenario } from './models-pack-activation-persistence.js';
import { modelsPackKimiModelScenario } from './models-pack-kimi-model.js';
import { modelsPackMemoryAutoScenario } from './models-pack-memory-auto.js';
import { modelsPackMemoryModelScenario } from './models-pack-memory-model.js';
import { mouseInputModeScenario } from './mouse-input-mode.js';
import { mouseModalAndAutocompleteScenario } from './mouse-modal-and-autocomplete.js';
import { multiAccountLoginScenario } from './multi-account-login.js';
import { newThreadFlagScenario } from './new-thread-flag.js';
import { notificationInboxCrudFlowScenario } from './notification-inbox-crud-flow.js';
import { notificationInboxReloadScenario } from './notification-inbox-reload.js';
import { notificationInboxToolFlowScenario } from './notification-inbox-tool-flow.js';
import { notificationSignalInterruptScenario } from './notification-signal-interrupt.js';
import { notificationSignalRenderingScenario } from './notification-signal-rendering.js';
import { notifyInputRequestHookScenario } from './notify-input-request-hook.js';
import { omAttachmentObservationScenario } from './om-attachment-observation.js';
import {
  omAutoPreviewAnthropicOnlyScenario,
  omAutoPreviewGoogleApiKeyScenario,
  omAutoPreviewStoredGoogleKeyScenario,
} from './om-auto-preview-credentials.js';
import { omAutoSelectionScenario } from './om-auto-selection.js';
import { omGlobalSettingsPersistenceScenario } from './om-global-settings-persistence.js';
import { omModelOverrideReloadScenario } from './om-model-override-reload.js';
import { omPackStartupRestoreScenario } from './om-pack-startup-restore.js';
import { omProviderErrorGuidanceScenario } from './om-provider-error-guidance.js';
import { omSettingsScenario } from './om-settings.js';
import { omStatusIndicatorScenario } from './om-status-indicator.js';
import { omThresholdPersistenceScenario } from './om-threshold-persistence.js';
import { onboardingOmFollowsLoginScenario } from './onboarding-om-follows-login.js';
import { openaiStrictSchemaScenario } from './openai-strict-schema.js';
import { packFallbackScenario } from './pack-fallback.js';
import { packFlagStartupScenario } from './pack-flag-startup.js';
import { permissionRequestHookScenario } from './permission-request-hook.js';
import { persistentGoalCommandsScenario } from './persistent-goal-commands.js';
import { persistentGoalJudgeDecisionScenario } from './persistent-goal-judge-decision.js';
import { persistentGoalReloadScenario } from './persistent-goal-reload.js';
import { planApprovalGoalHandoffScenario } from './plan-approval-goal-handoff.js';
import { planApprovalGoalReplacesActiveScenario } from './plan-approval-goal-replaces-active.js';
import { planApprovalHandoffScenario } from './plan-approval-handoff.js';
import { planApprovalRequestChangesScenario } from './plan-approval-request-changes.js';
import {
  pluginsAssetsLoadingScenario,
  pluginsBlockedConfigScenario,
  pluginsCommandUiScenario,
  pluginsGithubInstallInvalidPackageManagerScenario,
  pluginsGithubInstallMissingCorepackScenario,
  pluginsGithubInstallPnpm10Scenario,
  pluginsGithubInstallPnpm11Scenario,
  pluginsGithubInstallPnpm12Scenario,
  pluginsGithubPollUpdateScenario,
  pluginsGithubProviderSwapScenario,
  pluginsLocalHotReloadScenario,
  pluginsLocalReloadFailureScenario,
  pluginsLocalToolScenario,
  pluginsScaffoldInstallToolScenario,
  pluginsSignalProviderStartFailureScenario,
  pluginsStreamingToolOutputScenario,
} from './plugins.js';
import { previewLinesSettingsScenario } from './preview-lines-settings.js';
import { processShortcutsScenario } from './process-shortcuts.js';
import { profileCommandScenario } from './profile-command.js';
import { promptContextInstructionsScenario } from './prompt-context-instructions.js';
import { promptQueueInterleaveScenario } from './prompt-queue-interleave.js';
import { promptSuggestionScenario } from './prompt-suggestion.js';
import { providerHistoryCompatScenario } from './provider-history-compat.js';
import { providerHistoryRejectionRetryScenario } from './provider-history-rejection-retry.js';
import { providerSafetyRejectionScenario } from './provider-safety-rejection.js';
import { pruneCommandScenario } from './prune-command.js';
import { pruneRenderStateScenario } from './prune-render-state.js';
import { reportIssueCommandScenario } from './report-issue-command.js';
import { requestAccessModalScenario } from './request-access-modal.js';
import { resourceidDriftPromptAcceptScenario } from './resourceid-drift-prompt-accept.js';
import { resourceidDriftPromptDeclineScenario } from './resourceid-drift-prompt-decline.js';
import { resumeLockedThreadScenario } from './resume-locked-thread.js';
import { resumeMissingThreadScenario } from './resume-missing-thread.js';
import { schedulesCommandScenario } from './schedules-command.js';
import { schedulesMultilinePromptScenario } from './schedules-multiline-prompt.js';
import { settingsApiKeysNavigationScenario } from './settings-api-keys-navigation.js';
import { settingsStartupModelRestoreScenario } from './settings-startup-model-restore.js';
import { setupCompletionPersistenceScenario } from './setup-completion-persistence.js';
import { setupCustomPackCompletionScenario } from './setup-custom-pack-completion.js';
import { setupLoginRefreshScenario } from './setup-login-refresh.js';
import { setupNestedModelSelectorScenario } from './setup-nested-model-selector.js';
import { shellBoxStreamingScrollbackScenario } from './shell-box-streaming-scrollback.js';
import { shellDescriptionScenario } from './shell-description.js';
import { shellGroupedScenario } from './shell-grouped.js';
import { shellPassthroughConfiguredSettingsScenario } from './shell-passthrough-configured-settings.js';
import { shellPassthroughDuringRunScenario } from './shell-passthrough-during-run.js';
import { shellPassthroughEnvOverrideScenario } from './shell-passthrough-env-override.js';
import { shellPassthroughLongOutputScenario } from './shell-passthrough-long-output.js';
import { shellPassthroughNonpersistentScenario } from './shell-passthrough-nonpersistent.js';
import { skillTabAutocompleteScenario } from './skill-tab-autocomplete.js';
import { skillsCommandActivationScenario } from './skills-command-activation.js';
import { skillsSymlinkDedupeScenario } from './skills-symlink-dedupe.js';
import { slashSuggestionsPromptRowScenario } from './slash-suggestions-prompt-row.js';
import { startupInterruptedScenario } from './startup-interrupted.js';
import { startupScenario } from './startup.js';
import { stateCommandsScenario } from './state-commands.js';
import { stateSignalBrowserProcessorScenario } from './state-signal-browser-processor.js';
import { stateSignalReloadScenario } from './state-signal-reload.js';
import { stateSignalRenderingScenario } from './state-signal-rendering.js';
import { statusFooterInlineStartScenario } from './status-footer-inline-start.js';
import { steerDrainFailureRecoveryScenario } from './steer-drain-failure-recovery.js';
import { storageFallbackHistoryReloadScenario } from './storage-fallback-history-reload.js';
import { storageSettingsScenario } from './storage-settings.js';
import { storageStartupPgFallbackScenario } from './storage-startup-pg-fallback.js';
import { streamErrorRetryScenario } from './stream-error-retry.js';
import { streamingPreviewHeightScenario } from './streaming-preview-height.js';
import { streamingRenderStabilityScenario } from './streaming-render-stability.js';
import { streamingToolArgsScenario } from './streaming-tool-args.js';
import { subagentDelegationScenario } from './subagent-delegation.js';
import { subagentModelStartupRestoreScenario } from './subagent-model-startup-restore.js';
import { subagentPlanExecuteToolsScenario } from './subagent-plan-execute-tools.js';
import { subagentsCommandScenario } from './subagents-command.js';
import { taskInlineTransitionsScenario } from './task-inline-transitions.js';
import { taskPatchToolsScenario } from './task-patch-tools.js';
import { taskProgressEventsScenario } from './task-progress-events.js';
import { taskPromptContextNextTurnScenario } from './task-prompt-context-next-turn.js';
import { terminalResizeReflowScenario } from './terminal-resize-reflow.js';
import { themeFocusRecheckScenario, themeLiveSwitchScenario } from './theme-live-switch.js';
import { thinkPickerPerModelScenario } from './think-picker-per-model.js';
import { threadHistoryScenario } from './thread-history.js';
import { toolHistoryParityScenario } from './tool-history-parity.js';
import { toolHistoryReloadScenario } from './tool-history-reload.js';
import { toolSchemaCompatScenario } from './tool-schema-compat.js';
import { toolSuspensionSameRunResumeScenario } from './tool-suspension-same-run-resume.js';
import type { McE2eScenario, ScenarioName } from './types.js';
import { updateCommandPromptScenario } from './update-command-prompt.js';
import { updateStartupPromptScenario } from './update-startup-prompt.js';
import { visibleCommandsScenario } from './visible-commands.js';
import { webSearchProviderSettingsScenario } from './web-search-provider-settings.js';
import { webSearchRenderingScenario } from './web-search-rendering.js';
import { workIdleStatusScenario } from './work-idle-status.js';
import { workflowsCommandScenario } from './workflows-command.js';
import { workspaceCommandsScenario } from './workspace-commands.js';
import { workspacePlanModeToolsScenario } from './workspace-plan-mode-tools.js';
import { workspaceToolNamesScenario } from './workspace-tool-names.js';
import { workspaceToolOutputRenderingScenario } from './workspace-tool-output-rendering.js';
import { worktreeCrossThreadResumeScenario } from './worktree-cross-thread-resume.js';
import { worktreeThreadScopingScenario } from './worktree-thread-scoping.js';

import { yoloOffSaveFailureScenario } from './yolo-off-save-failure.js';
export type { McE2eScenario, McE2eScenarioRuntime, ScenarioName } from './types.js';

export const scenarios: Record<ScenarioName, McE2eScenario> = {
  startup: startupScenario,
  'factory-client-mode': factoryClientModeScenario,
  'abort-followup': abortFollowupScenario,
  'abort-escape-off': abortEscapeOffScenario,
  'abort-escape-durable': abortEscapeDurableScenario,
  'abort-escape-evented': abortEscapeEventedScenario,
  'abort-queued-followup': abortQueuedFollowupScenario,
  'startup-interrupted': startupInterruptedScenario,
  'branch-context-long-name': branchContextLongNameScenario,
  'branch-commands': branchCommandsScenario,
  'active-signal-followup': activeSignalFollowupScenario,
  'agent-connections-cross-project': agentConnectionsCrossProjectScenario,
  'agent-connections-expected-reply-watchdog': agentConnectionsExpectedReplyWatchdogScenario,
  'agent-connections-notification-signal': agentConnectionsNotificationSignalScenario,
  'agent-connections-tool-flow': agentConnectionsToolFlowScenario,
  'agents-md-autoload': agentsMdAutoloadScenario,
  'autocomplete-wrapping-navigation': autocompleteWrappingNavigationScenario,
  'slash-suggestions-prompt-row': slashSuggestionsPromptRowScenario,
  'api-key-delete-env': apiKeyDeleteEnvScenario,
  'api-key-multi-provider-delete': apiKeyMultiProviderDeleteScenario,
  'approval-overlay-focus': approvalOverlayFocusScenario,
  'api-key-prompt': apiKeyPromptScenario,
  'api-key-reopen-stored': apiKeyReopenStoredScenario,
  'ask-user-advanced-prompts': askUserAdvancedPromptsScenario,
  'ask-user-answer-holds-prompt': askUserAnswerHoldsPromptScenario,
  'ask-user-typed-abort': askUserTypedAbortScenario,
  'ask-user-recommended-option': askUserRecommendedOptionScenario,
  'automated-chat': automatedChatScenario,
  'prompt-suggestion': promptSuggestionScenario,
  'automated-chat-unix-pubsub': automatedChatUnixPubSubScenario,
  'background-adoption-deferred': backgroundAdoptionDeferredScenario,
  'background-adoption-awaited': backgroundAdoptionAwaitedScenario,
  'background-adoption-cancel': backgroundAdoptionCancelScenario,
  'background-adoption-failure': backgroundAdoptionFailureScenario,
  'background-placeholder-opt-in': backgroundPlaceholderOptInScenario,
  'background-placeholder-opt-out': backgroundPlaceholderOptOutScenario,
  'background-subagents': backgroundSubagentsScenario,
  'background-tools-settings': backgroundToolsSettingsScenario,
  'experimental-agent-durable': experimentalAgentDurableScenario,
  'experimental-agent-evented': experimentalAgentEventedScenario,
  'experimental-agent-settings': experimentalAgentSettingsScenario,
  'experimental-code-mode-runtime': experimentalCodeModeRuntimeScenario,
  'experimental-code-mode-settings': experimentalCodeModeSettingsScenario,
  'browser-active-pending-status': browserActivePendingStatusScenario,
  'browser-profile-provider-mismatch': browserProfileProviderMismatchScenario,
  'browser-model-picker': browserModelPickerScenario,
  'browser-viewport': browserViewportScenario,
  'browser-settings-persistence': browserSettingsPersistenceScenario,
  'browser-status-model': browserStatusModelScenario,
  'browser-status-chat-model': browserStatusChatModelScenario,
  'browser-startup-restore': browserStartupRestoreScenario,
  'browser-tool-unavailable': browserToolUnavailableScenario,
  'browserbase-startup-restore': browserbaseStartupRestoreScenario,
  'browser-toggle-attach': browserToggleAttachScenario,
  'browser-wizard-browserbase': browserWizardBrowserbaseScenario,
  'browser-wizard-export': browserWizardExportScenario,
  'clipboard-image-paste': clipboardImagePasteScenario,
  'code-mode-nested-calls': codeModeNestedCallsScenario,
  'code-mode-paused-calls': codeModePausedCallsScenario,
  'connect-command': connectCommandScenario,
  'commit-attribution-prompt': commitAttributionPromptScenario,
  'codex-fast-model-picker': codexFastModelPickerScenario,
  'model-picker-order': modelPickerOrderScenario,
  'custom-config-dir': customConfigDirScenario,
  'custom-pack-import-overwrite': customPackImportOverwriteScenario,
  'custom-pack-import-rename': customPackImportRenameScenario,
  'custom-pack-rename-active': customPackRenameActiveScenario,
  'custom-provider-delete': customProviderDeleteScenario,
  'custom-provider-edit-share-import': customProviderEditShareImportScenario,
  'custom-provider-endpoint-checks': customProviderEndpointChecksScenario,
  'custom-provider-html-error': customProviderHtmlErrorScenario,
  'custom-provider-management': customProviderManagementScenario,
  'custom-provider-modal-validation': customProviderModalValidationScenario,
  'custom-provider-model-selector': customProviderModelSelectorScenario,
  'custom-slash-command': customSlashCommandScenario,
  'ctrlf-queued-custom-slash': ctrlfQueuedCustomSlashScenario,
  'ctrlf-queued-image-followup': ctrlfQueuedImageFollowupScenario,
  'debug-logging': debugLoggingScenario,
  'file-attachment-blocked-retry': fileAttachmentBlockedRetryScenario,
  'file-attachment-history-reload': fileAttachmentHistoryReloadScenario,
  'file-autocomplete': fileAutocompleteScenario,
  'first-run-onboarding': firstRunOnboardingScenario,
  'github-signals-command': githubSignalsCommandScenario,
  'schedules-command': schedulesCommandScenario,
  'schedules-multiline-prompt': schedulesMultilinePromptScenario,
  'github-signals-multi-subscribe': githubSignalsMultiSubscribeScenario,
  'github-signals-legacy-upgrade': githubSignalsLegacyUpgradeScenario,
  'github-signals-tool-multi-subscribe': githubSignalsToolMultiSubscribeScenario,
  'github-signals-incremental': githubSignalsIncrementalScenario,
  'github-signals-notification-reload': githubSignalsNotificationReloadScenario,
  'github-signals-polling-inbox': githubSignalsPollingInboxScenario,
  'github-signals-unsubscribe-reload': githubSignalsUnsubscribeReloadScenario,
  'goal-api-error-stops-loop': goalApiErrorStopsLoopScenario,
  'goal-duration-tool-approval': goalDurationToolApprovalScenario,
  'always-allow-revoke': alwaysAllowRevokeScenario,
  'yolo-off-save-failure': yoloOffSaveFailureScenario,
  'goal-fresh-thread-persistence': goalFreshThreadPersistenceScenario,
  'goal-judge-om-model-isolation': goalJudgeOmModelIsolationScenario,
  'goal-judge-single-render': goalJudgeSingleRenderScenario,
  'goal-judge-esc-loaded': goalJudgeEscLoadedScenario,
  'goal-judge-esc-unloaded': goalJudgeEscUnloadedScenario,
  'goal-max-runs-ends-goal': goalMaxRunsEndsGoalScenario,
  'goal-resume-single-render': goalResumeSingleRenderScenario,
  'goal-survives-new-thread': goalSurvivesNewThreadScenario,
  'controller-api-config': controllerApiConfigScenario,
  'headless-mcp-tool-availability': headlessMcpToolAvailabilityScenario,
  'initial-prompt': initialPromptScenario,
  'initial-prompt-skill': initialPromptSkillScenario,
  'initial-prompt-resume': initialPromptResumeScenario,
  'tui-prompt-resume': tuiPromptResumeScenario,
  'hidden-reasoning-single-label': hiddenReasoningSingleLabelScenario,
  'visible-commands': visibleCommandsScenario,
  'integration-commands': integrationCommandsScenario,
  'lifecycle-hooks-configured': lifecycleHooksConfiguredScenario,
  'lifecycle-hooks-events': lifecycleHooksEventsScenario,
  'login-dialog-masked-input': loginDialogMaskedInputScenario,
  'login-preserves-model-pack': loginPreservesModelPackScenario,
  'login-keeps-om-auto': loginKeepsOmAutoScenario,
  'modal-and-shell': modalAndShellScenario,
  'mcp-disable-enable': mcpDisableEnableScenario,
  'mcp-http-tool-call': mcpHttpToolCallScenario,
  'mcp-long-running-tool': mcpLongRunningToolScenario,
  'mcp-oauth-authenticate': mcpOauthAuthenticateScenario,
  'mcp-oauth-cancel': mcpOauthCancelScenario,
  'mcp-oauth-registration': mcpOauthRegistrationScenario,
  'mcp-reload-config': mcpReloadConfigScenario,
  'mcp-selector-reconnect': mcpSelectorReconnectScenario,
  'mcp-server-config': mcpServerConfigScenario,
  'mcp-skipped-validation': mcpSkippedValidationScenario,
  'bedrock-model-discovery': bedrockModelDiscoveryScenario,
  'model-search': modelSearchScenario,
  'mouse-modal-and-autocomplete': mouseModalAndAutocompleteScenario,
  'mouse-input-mode': mouseInputModeScenario,
  'model-selection-api-key-prompt': modelSelectionApiKeyPromptScenario,
  'model-selection-cancel-env': modelSelectionCancelEnvScenario,
  'mode-switch-applies-pack-model': modeSwitchAppliesPackModelScenario,
  'models-pack-activation-persistence': modelsPackActivationPersistenceScenario,
  'models-pack-kimi-model': modelsPackKimiModelScenario,
  'models-pack-memory-auto': modelsPackMemoryAutoScenario,
  'models-pack-memory-model': modelsPackMemoryModelScenario,
  'notification-inbox-crud-flow': notificationInboxCrudFlowScenario,
  'notification-inbox-reload': notificationInboxReloadScenario,
  'notification-inbox-tool-flow': notificationInboxToolFlowScenario,
  'notification-signal-interrupt': notificationSignalInterruptScenario,
  'notification-signal-rendering': notificationSignalRenderingScenario,
  'notify-input-request-hook': notifyInputRequestHookScenario,
  'knowledge-browser': knowledgeBrowserScenario,
  'knowledge-settings': knowledgeSettingsScenario,
  'missing-embedder-headless': missingEmbedderHeadlessScenario,
  'missing-embedder-tui': missingEmbedderTuiScenario,
  'om-attachment-observation': omAttachmentObservationScenario,
  'om-auto-selection': omAutoSelectionScenario,
  'om-auto-preview-google-api-key': omAutoPreviewGoogleApiKeyScenario,
  'om-auto-preview-stored-google-key': omAutoPreviewStoredGoogleKeyScenario,
  'om-auto-preview-anthropic-only': omAutoPreviewAnthropicOnlyScenario,
  'om-global-settings-persistence': omGlobalSettingsPersistenceScenario,
  'om-model-override-reload': omModelOverrideReloadScenario,
  'om-pack-startup-restore': omPackStartupRestoreScenario,
  'om-provider-error-guidance': omProviderErrorGuidanceScenario,
  'om-settings': omSettingsScenario,
  'om-status-indicator': omStatusIndicatorScenario,
  'om-threshold-persistence': omThresholdPersistenceScenario,
  'onboarding-om-follows-login': onboardingOmFollowsLoginScenario,
  'openai-strict-schema': openaiStrictSchemaScenario,
  'persistent-goal-commands': persistentGoalCommandsScenario,
  'persistent-goal-judge-decision': persistentGoalJudgeDecisionScenario,
  'persistent-goal-reload': persistentGoalReloadScenario,
  'plan-approval-goal-handoff': planApprovalGoalHandoffScenario,
  'plan-approval-goal-replaces-active': planApprovalGoalReplacesActiveScenario,
  'plan-approval-handoff': planApprovalHandoffScenario,
  'plan-approval-request-changes': planApprovalRequestChangesScenario,
  'permission-request-hook': permissionRequestHookScenario,
  'plugins-local-tool': pluginsLocalToolScenario,
  'plugins-local-hot-reload': pluginsLocalHotReloadScenario,
  'plugins-local-reload-failure': pluginsLocalReloadFailureScenario,
  'plugins-signal-provider-start-failure': pluginsSignalProviderStartFailureScenario,
  'plugins-github-install-gh-cli-pnpm-10': pluginsGithubInstallPnpm10Scenario,
  'plugins-github-install-gh-cli-pnpm-11': pluginsGithubInstallPnpm11Scenario,
  'plugins-github-install-gh-cli-pnpm-12': pluginsGithubInstallPnpm12Scenario,
  'plugins-github-install-missing-corepack': pluginsGithubInstallMissingCorepackScenario,
  'plugins-github-install-invalid-package-manager': pluginsGithubInstallInvalidPackageManagerScenario,
  'plugins-github-poll-update': pluginsGithubPollUpdateScenario,
  'plugins-github-provider-swap': pluginsGithubProviderSwapScenario,
  'plugins-blocked-config': pluginsBlockedConfigScenario,
  'plugins-scaffold-install-tool': pluginsScaffoldInstallToolScenario,
  'plugins-streaming-tool-output': pluginsStreamingToolOutputScenario,
  'plugins-assets-loading': pluginsAssetsLoadingScenario,
  'plugins-command-ui': pluginsCommandUiScenario,
  'process-shortcuts': processShortcutsScenario,
  'provider-history-compat': providerHistoryCompatScenario,
  'provider-history-rejection-retry': providerHistoryRejectionRetryScenario,
  'provider-safety-rejection': providerSafetyRejectionScenario,
  'prompt-context-instructions': promptContextInstructionsScenario,
  'prompt-queue-interleave': promptQueueInterleaveScenario,
  'profile-command': profileCommandScenario,
  'prune-command': pruneCommandScenario,
  'prune-render-state': pruneRenderStateScenario,
  'cross-agent-settings': crossAgentSettingsScenario,
  'legacy-settings-no-prompt': legacySettingsNoPromptScenario,
  'legacy-settings-upgrade': legacySettingsUpgradeScenario,
  'preview-lines-settings': previewLinesSettingsScenario,
  'shell-box-streaming-scrollback': shellBoxStreamingScrollbackScenario,
  'theme-live-switch': themeLiveSwitchScenario,
  'theme-focus-recheck': themeFocusRecheckScenario,
  'shell-description': shellDescriptionScenario,
  'shell-grouped': shellGroupedScenario,
  'web-search-provider-settings': webSearchProviderSettingsScenario,
  'streaming-preview-height': streamingPreviewHeightScenario,
  'tool-history-parity': toolHistoryParityScenario,
  'report-issue-command': reportIssueCommandScenario,
  'request-access-modal': requestAccessModalScenario,
  'state-commands': stateCommandsScenario,
  'state-signal-browser-processor': stateSignalBrowserProcessorScenario,
  'state-signal-reload': stateSignalReloadScenario,
  'state-signal-rendering': stateSignalRenderingScenario,
  'steer-drain-failure-recovery': steerDrainFailureRecoveryScenario,
  'setup-completion-persistence': setupCompletionPersistenceScenario,
  'setup-custom-pack-completion': setupCustomPackCompletionScenario,
  'setup-login-refresh': setupLoginRefreshScenario,
  'setup-nested-model-selector': setupNestedModelSelectorScenario,
  'settings-api-keys-navigation': settingsApiKeysNavigationScenario,
  'settings-startup-model-restore': settingsStartupModelRestoreScenario,
  'legacy-thread-model-restore': legacyThreadModelRestoreScenario,
  'saved-thread-model-restore': savedThreadModelRestoreScenario,
  'shell-passthrough-during-run': shellPassthroughDuringRunScenario,
  'shell-passthrough-configured-settings': shellPassthroughConfiguredSettingsScenario,
  'shell-passthrough-env-override': shellPassthroughEnvOverrideScenario,
  'shell-passthrough-long-output': shellPassthroughLongOutputScenario,
  'shell-passthrough-nonpersistent': shellPassthroughNonpersistentScenario,
  'skill-tab-autocomplete': skillTabAutocompleteScenario,
  'skills-command-activation': skillsCommandActivationScenario,
  'skills-symlink-dedupe': skillsSymlinkDedupeScenario,
  'status-footer-inline-start': statusFooterInlineStartScenario,
  'storage-fallback-history-reload': storageFallbackHistoryReloadScenario,
  'storage-settings': storageSettingsScenario,
  'storage-startup-pg-fallback': storageStartupPgFallbackScenario,
  'stream-error-retry': streamErrorRetryScenario,
  'account-rotation': accountRotationScenario,
  'account-routing-targeted': accountRoutingTargetedScenario,
  'pack-fallback': packFallbackScenario,
  'pack-flag-startup': packFlagStartupScenario,
  'multi-account-login': multiAccountLoginScenario,
  'streaming-render-stability': streamingRenderStabilityScenario,
  'streaming-tool-args': streamingToolArgsScenario,
  'subagents-command': subagentsCommandScenario,
  'subagent-delegation': subagentDelegationScenario,
  'subagent-plan-execute-tools': subagentPlanExecuteToolsScenario,
  'subagent-model-startup-restore': subagentModelStartupRestoreScenario,
  'task-inline-transitions': taskInlineTransitionsScenario,
  'task-patch-tools': taskPatchToolsScenario,
  'task-progress-events': taskProgressEventsScenario,
  'task-prompt-context-next-turn': taskPromptContextNextTurnScenario,
  'terminal-resize-reflow': terminalResizeReflowScenario,
  'think-picker-per-model': thinkPickerPerModelScenario,
  'thread-history': threadHistoryScenario,
  'resume-locked-thread': resumeLockedThreadScenario,
  'resume-missing-thread': resumeMissingThreadScenario,
  'new-thread-flag': newThreadFlagScenario,
  'tool-history-reload': toolHistoryReloadScenario,
  'tool-schema-compat': toolSchemaCompatScenario,
  'tool-suspension-same-run-resume': toolSuspensionSameRunResumeScenario,
  'update-command-prompt': updateCommandPromptScenario,
  'update-startup-prompt': updateStartupPromptScenario,
  'web-search-rendering': webSearchRenderingScenario,
  'gateway-web-search': gatewayWebSearchScenario,
  'workspace-commands': workspaceCommandsScenario,
  'workspace-plan-mode-tools': workspacePlanModeToolsScenario,
  'workspace-tool-names': workspaceToolNamesScenario,
  'workspace-tool-output-rendering': workspaceToolOutputRenderingScenario,
  'workflows-command': workflowsCommandScenario,
  'work-idle-status': workIdleStatusScenario,
  'resourceid-drift-prompt-accept': resourceidDriftPromptAcceptScenario,
  'resourceid-drift-prompt-decline': resourceidDriftPromptDeclineScenario,
  'worktree-cross-thread-resume': worktreeCrossThreadResumeScenario,
  'worktree-thread-scoping': worktreeThreadScopingScenario,
};

export function getScenario(name: ScenarioName): McE2eScenario {
  return scenarios[name];
}

export function listScenarios(): McE2eScenario[] {
  return Object.values(scenarios);
}
