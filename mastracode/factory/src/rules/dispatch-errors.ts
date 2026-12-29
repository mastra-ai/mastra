import type { FactoryRuleRejectionCode, FactoryDispatchFailureCode } from '@internal/factory-contract';
import type { StoredFactoryDispatchFailureCode } from '../storage/domains/work-items/base.js';

interface FactoryDispatchFailureMetadata {
  /** A person may retry the failed decision. */
  canRetry: boolean;
  /** `false` when only a person's retry can succeed: the dispatcher does not try again on its own. */
  autoRetry?: false;
  label: string;
}

const FAILURE_METADATA = {
  session_unavailable: { canRetry: true, label: 'Factory session unavailable' },
  source_control_missing: { canRetry: true, label: 'Source-control connection unavailable' },
  source_repository_missing: { canRetry: true, label: 'Source repository unavailable' },
  source_repository_ambiguous: { canRetry: true, label: 'Work item repository unresolved' },
  unsupported_provider_item: { canRetry: false, label: 'Unsupported provider work item' },
  // The phase names an agent only another host runs; retrying cannot change that.
  unsupported_agent: { canRetry: false, label: "Factory does not run this phase's agent" },
  notification_delivery_failed: { canRetry: true, label: 'Factory message delivery failed' },
  run_terminal_event_missing: { canRetry: false, label: 'Agent run terminal event was not observed' },
  run_incomplete: { canRetry: true, label: 'Agent run ended before completing the working phase' },
  skill_delivery_ambiguous: { canRetry: false, label: 'Factory skill delivery could not be confirmed' },
  run_overdue: { canRetry: false, label: 'Agent run is overdue' },
  repository_git_missing: { canRetry: false, label: 'Git is unavailable in the workspace' },
  repository_sandbox_unresponsive: { canRetry: true, label: 'Workspace sandbox stopped responding' },
  repository_egress_blocked: { canRetry: false, label: 'Repository network access is blocked' },
  repository_clone_failed: { canRetry: true, label: 'Repository clone failed' },
  repository_pull_failed: { canRetry: true, label: 'Repository update failed' },
  repository_push_failed: { canRetry: true, label: 'Repository push failed' },
  repository_commit_failed: { canRetry: true, label: 'Repository commit failed' },
  repository_cli_missing: { canRetry: false, label: 'GitHub CLI is unavailable in the workspace' },
  repository_pr_failed: { canRetry: true, label: 'Pull request creation failed' },
  run_configuration_invalid: { canRetry: false, label: 'Run configuration rejected by provider' },
  run_credentials_unavailable: { canRetry: true, label: 'Model credentials unavailable for the run' },
  // The run's request carries no user, so every retry fails the same way; a person has to start it.
  run_user_unauthenticated: { canRetry: false, label: 'Run started without an authenticated user' },
  // Automatic work runs as the Factory, on the organization's keys only. Trying again cannot add one,
  // so the dispatcher stops at once; a person retries after adding the key.
  factory_org_key_missing: {
    canRetry: true,
    autoRetry: false,
    label: 'Add an organization model key to run this automatically',
  },
  // Nobody chose a model and no provider is connected in the run's credential scope. Trying again
  // cannot add either, so the dispatcher stops at once; a person retries after changing the settings.
  run_model_missing: {
    canRetry: true,
    autoRetry: false,
    label: 'No model is set for this run',
  },
  // The provider account is out of allowance, so replaying the whole run only burns attempts: the
  // request reaches the provider the same way every time. Stop after one attempt and let a person
  // retry once the limit resets or after they shrink the request.
  run_provider_limited: {
    canRetry: true,
    autoRetry: false,
    label: 'Provider rate limit or quota reached',
  },
  // The provider sign-in is missing or no longer works; a retry fails the same way until someone signs in.
  run_sign_in_required: {
    canRetry: true,
    autoRetry: false,
    label: 'Model provider sign-in required',
  },
  // A processor (a guardrail, a spending limit) stopped the run on purpose, so a person decides whether to run it again.
  run_stopped_by_processor: {
    canRetry: true,
    autoRetry: false,
    label: 'Run stopped by a processor',
  },
  run_failed: { canRetry: true, label: 'Agent run ended in error' },
  unknown: { canRetry: true, label: 'Factory automation failed' },
  // Retired: no path writes these any more, stored rows still read through here.
  plan_awaiting_approval: { canRetry: false, label: 'Plan waiting for review' },
  run_awaiting_input: { canRetry: false, label: 'Agent is waiting for an answer' },
} satisfies Record<StoredFactoryDispatchFailureCode, FactoryDispatchFailureMetadata>;

export class FactoryDispatchError extends Error {
  constructor(
    readonly code: FactoryDispatchFailureCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'FactoryDispatchError';
  }
}

/** A transition the board's rules rejected while a decision was being applied. */
export class FactoryRuleRejectedError extends Error {
  constructor(
    readonly code: FactoryRuleRejectionCode,
    reason: string,
    /** Every retry would replay this same refusal, so only a person can move the work on. */
    readonly settled = false,
  ) {
    super(`${code}: ${reason}`);
    this.name = 'FactoryRuleRejectedError';
  }
}

export function factoryDispatchFailureCode(error: unknown): FactoryDispatchFailureCode {
  return error instanceof FactoryDispatchError ? error.code : 'unknown';
}

/** Whether `code` is a dispatch failure's code (a board rule's refusal code is not). */
export function isFactoryDispatchFailureCode(code: string): code is StoredFactoryDispatchFailureCode {
  return Object.hasOwn(FAILURE_METADATA, code);
}

export function factoryDispatchFailureMetadata(
  code: StoredFactoryDispatchFailureCode | null,
): FactoryDispatchFailureMetadata {
  return code === null ? FAILURE_METADATA.unknown : FAILURE_METADATA[code];
}
