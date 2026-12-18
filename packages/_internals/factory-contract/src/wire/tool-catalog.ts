// Browser-safe: part of @internal/factory-contract, which Factory's server and UIs share.

/** Where a session tool comes from, as the tool catalog groups it. */
export const FACTORY_TOOL_GROUPS = ['source_control', 'factory', 'integration', 'custom', 'connect'] as const;
export type FactoryToolGroup = (typeof FACTORY_TOOL_GROUPS)[number];

/** One tool Factory sessions get, as the tool catalog lists it for phases to grant. */
export interface FactoryCatalogTool {
  id: string;
  label: string;
  description: string | null;
  group: FactoryToolGroup;
  /** The Factory integration an `integration` tool comes from, such as `linear`. */
  integrationId?: string;
  /** That integration's display name, such as `Linear`. */
  integrationName?: string;
}

/** The catalog Factory serves: every tool its sessions get that a phase can grant. */
export interface FactoryToolCatalog {
  tools: FactoryCatalogTool[];
  /** Why the configured or Connect tools are missing from `tools`, when they couldn't be resolved. */
  problem?: string;
}

function tool(group: 'source_control' | 'factory', id: string, label: string, description: string): FactoryCatalogTool {
  return { id, label, description, group };
}

const sourceControl = (id: string, label: string, description: string) =>
  tool('source_control', id, label, description);
const factory = (id: string, label: string, description: string) => tool('factory', id, label, description);

/**
 * Factory's own session tools a phase can grant. The tools that move a card or end a phase
 * (`factory_transition_work_item`, `factory_report_outcome`, `factory_self_review`) aren't here: every phase
 * keeps them, and a phase's exit tool decides the ones that end it.
 */
export const FACTORY_SESSION_TOOLS: readonly FactoryCatalogTool[] = [
  sourceControl(
    'source_control_fetch_branch',
    'Fetches GitLab branches',
    'Fetch the session merge request source and target.',
  ),
  sourceControl(
    'source_control_rewrite_branch',
    'Rewrites GitLab branches',
    'Allow a working session to publish rebased history on its own merge request branch.',
  ),
  sourceControl('source_control_push_branch', 'Pushes branches', "Push the session's branch."),
  sourceControl(
    'source_control_refresh_change_request_checkout',
    'Refreshes change request checkouts',
    "Bring the session's checkout of a change request up to date.",
  ),
  sourceControl('source_control_create_change_request', 'Opens change requests', 'Open a pull or merge request.'),
  sourceControl(
    'source_control_hand_off_change_request',
    'Hands off to review',
    'Open the change request, or comment on the open one with what changed.',
  ),
  sourceControl(
    'source_control_update_change_request',
    'Edits change requests',
    "Edit a change request's title or body.",
  ),
  sourceControl('source_control_get_change_request', 'Reads change requests', 'Read a pull or merge request.'),
  sourceControl(
    'source_control_list_change_request_reviews',
    'Reads reviews',
    'List the reviews submitted on a change request.',
  ),
  sourceControl(
    'source_control_review_change_request',
    'Reviews change requests',
    'Approve, request changes on or comment on a change request.',
  ),
  sourceControl(
    'source_control_request_reviewers',
    'Requests reviewers',
    'Ask people or teams to review a change request.',
  ),
  sourceControl('source_control_merge_change_request', 'Merges change requests', 'Merge a pull or merge request.'),
  sourceControl(
    'source_control_list_change_request_comments',
    'Reads comments',
    'List the top-level comments on a change request.',
  ),
  sourceControl(
    'source_control_comment_change_request',
    'Comments on change requests',
    'Post a top-level comment on a change request.',
  ),
  sourceControl(
    'source_control_update_change_request_comment',
    'Edits comments',
    'Edit a top-level comment on a change request.',
  ),
  sourceControl(
    'source_control_delete_change_request_comment',
    'Deletes comments',
    'Delete a top-level comment on a change request.',
  ),
  sourceControl(
    'source_control_list_diff_comments',
    'Reads diff comments',
    'List the line comments on a change request.',
  ),
  sourceControl(
    'source_control_create_diff_comment',
    'Comments on diffs',
    'Comment on a line of a change request, or reply to a diff thread.',
  ),
  sourceControl('source_control_update_diff_comment', 'Edits diff comments', 'Edit a line comment.'),
  sourceControl('source_control_delete_diff_comment', 'Deletes diff comments', 'Delete a line comment.'),
  sourceControl('source_control_resolve_diff_thread', 'Resolves diff threads', 'Resolve or reopen a review thread.'),
  factory('factory_list_work_items', 'Lists cards', "List the project's cards."),
  factory('factory_inspect_work_item', 'Reads cards', 'Read everything Factory knows about one card.'),
  factory('factory_list_attention', 'Lists what needs attention', 'List the cards and runs that need a person.'),
  factory('factory_create_work_item', 'Creates cards', 'Create a card.'),
  factory('factory_update_work_item', 'Edits cards', "Edit a card's title, description, repository or parent."),
  factory('factory_subscribe_work_item', 'Follows cards', 'Follow a card from this session.'),
  factory('factory_unsubscribe_work_item', 'Unfollows cards', 'Stop following a card.'),
  factory('factory_retry_decision', 'Retries runs', 'Retry a Factory run that failed.'),
  factory('factory_dismiss_decision', 'Dismisses runs', 'Dismiss a proposed Factory run.'),
  factory('factory_resolve_proposal', 'Answers proposals', 'Accept or decline a proposed run.'),
  factory('factory_answer_approval', 'Answers approvals', 'Approve or decline a tool call another session waits on.'),
  factory('factory_start_session', 'Starts sessions', 'Start a session on a card.'),
  factory('factory_switch_session_model', 'Switches models', "Switch a session's model."),
  factory('factory_signal_session', 'Messages sessions', 'Send a message to another session.'),
  factory('factory_message_origin', 'Replies to the origin', 'Reply where the card came from, such as its issue.'),
  factory('factory_list_side_sessions', 'Lists side sessions', 'List the sessions this one started.'),
  factory('factory_subscribe_session', 'Follows sessions', "Follow another session's runs."),
  factory('factory_unsubscribe_session', 'Unfollows sessions', 'Stop following a session.'),
  factory('factory_list_audit_events', 'Reads the audit log', "List the project's audit events."),
  factory('restart_sandbox', 'Restarts sandboxes', "Restart the session's sandbox, or replace it with a fresh one."),
  factory('factory_sandbox_port_url', 'Shares sandbox ports', 'Get a URL for a port open in the sandbox.'),
];
