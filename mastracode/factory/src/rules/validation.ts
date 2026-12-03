import {
  ACTIVITY_EVENTS,
  BOARD_IDENTIFIER_RE,
  IDENTIFIER_RE,
  MAX_BOARD_IDENTIFIER_LENGTH,
  CLOSE_REASONS,
  isUpdateEvent,
  STATUS_EVENTS,
} from '@internal/factory-contract';
import type {
  BoardEventFacts,
  FactoryCommitDecision,
  FactoryRouteEventDecision,
  FactoryRuleDecision,
  FactoryRuleJsonValue,
  FactoryRuleRejectionCode,
  FactoryTransitionDecision,
  ItemChange,
  WorkItemSource,
} from '@internal/factory-contract';
import { CODE_AGENT_ID } from '@mastra/code-sdk/constants';
import type { BoardRegistry } from '../boards/registry.js';

// Kept so `@mastra/factory/rules/validation` still exports them after they moved to the shared contract.
export { BOARD_IDENTIFIER_RE, IDENTIFIER_RE, MAX_BOARD_IDENTIFIER_LENGTH };

export const MAX_FACTORY_RULE_CAUSAL_DEPTH = 8;

const MAX_VERSION_LENGTH = 128;
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;
const MAX_REASON_LENGTH = 512;
const MAX_TITLE_LENGTH = 512;
const MAX_DESCRIPTION_LENGTH = 8000;
const MAX_MESSAGE_LENGTH = 8_192;
const MAX_ARGUMENTS_LENGTH = 4_096;
export const MAX_ROLE_LENGTH = 32;
export const MAX_TOOL_NAME_LENGTH = 128;
export const MAX_SKILL_NAME_LENGTH = 128;
const MAX_SOURCE_KEY_LENGTH = 256;
const MAX_URL_LENGTH = 2_048;
const MAX_METADATA_JSON_LENGTH = 16_384;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_COLLECTION_SIZE = 100;

/** A source reference such as `acme/app#12` or `group/sub/project#3`. */
const SOURCE_REFERENCE_RE = /^[a-z0-9_][a-z0-9_.\/-]*#\d+$/i;
/** A provider login such as `octocat`, `dependabot[bot]`, `jane.doe` or GitLab's `_jane`. */
const LOGIN_RE = /^[a-z0-9_][a-z0-9_.-]*(\[bot\])?$/i;
const MAX_LOGIN_LENGTH = 100;
export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** An agent id as a board phase or a run decision names it: a slug or a UUID. */
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SENSITIVE_KEY_RE = /(?:authorization|cookie|credential|password|secret|token)/i;
const WORK_ITEM_SOURCES: readonly WorkItemSource[] = [
  'github-issue',
  'github-pr',
  'gitlab-issue',
  'gitlab-pr',
  'linear-issue',
  'jira-issue',
  'incidentio-follow-up',
  'github-dependabot-alert',
  'vanta-vulnerability',
  'detail-finding',
  'platform-alert',
  'manual',
];
const REJECTION_CODES: readonly FactoryRuleRejectionCode[] = [
  'forbidden',
  'invalid_transition',
  'missing_binding',
  'stale',
  'timeout',
  'rule_error',
  'causal_depth_exceeded',
  'repeated_transition',
];

export class FactoryRuleValidationError extends Error {
  readonly code = 'invalid_factory_rule';

  constructor(message: string) {
    super(message);
    this.name = 'FactoryRuleValidationError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  if (Object.keys(value).some(key => !allowed.has(key))) {
    throw new FactoryRuleValidationError(`${label} contains an unsupported field.`);
  }
}

function boundedString(value: unknown, label: string, max: number, pattern?: RegExp): string {
  if (typeof value !== 'string') throw new FactoryRuleValidationError(`${label} must be a string.`);
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > max || (pattern && !pattern.test(normalized))) {
    throw new FactoryRuleValidationError(`${label} is invalid.`);
  }
  return normalized;
}

/** Factory's code agent id in another case: no agent's id, or it would pass for a second agent beside it. */
export function isMiscasedCodeAgentId(value: unknown): boolean {
  return typeof value === 'string' && value !== CODE_AGENT_ID && value.toLowerCase() === CODE_AGENT_ID;
}

export function isAgentId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_ID_RE.test(value) && !isMiscasedCodeAgentId(value);
}

export function isBoardIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_BOARD_IDENTIFIER_LENGTH && BOARD_IDENTIFIER_RE.test(value);
}

function boardIdentifier(value: unknown, label: string): string {
  if (!isBoardIdentifier(value)) {
    throw new FactoryRuleValidationError(`${label} is invalid.`);
  }
  return value;
}

function boardEvent(value: unknown, label: string): BoardEventFacts {
  if (!isPlainObject(value)) throw new FactoryRuleValidationError(`${label} event must be an object.`);
  assertExactKeys(
    value,
    [
      'type',
      'reason',
      'labels',
      'assignees',
      'pullRequest',
      'pullRequestTrusted',
      'actorTrusted',
      'pullRequestWorking',
      'closedIssue',
    ],
    `${label} event`,
  );
  const type = enumValue(value.type, STATUS_EVENTS, `${label} event type`);
  const reason =
    value.reason === undefined ? undefined : enumValue(value.reason, CLOSE_REASONS, `${label} event reason`);
  if ((value.labels !== undefined || value.assignees !== undefined) && !isUpdateEvent(type)) {
    throw new FactoryRuleValidationError(`${label} event only carries changes on an update.`);
  }
  const labels = itemChange(value.labels, `${label} event labels`);
  const assignees = itemChange(value.assignees, `${label} event assignees`);
  if (value.pullRequestTrusted !== undefined && typeof value.pullRequestTrusted !== 'boolean') {
    throw new FactoryRuleValidationError(`${label} event pullRequestTrusted must be a boolean.`);
  }
  if (value.actorTrusted !== undefined && typeof value.actorTrusted !== 'boolean') {
    throw new FactoryRuleValidationError(`${label} event actorTrusted must be a boolean.`);
  }
  if (value.pullRequestWorking !== undefined && typeof value.pullRequestWorking !== 'boolean') {
    throw new FactoryRuleValidationError(`${label} event pullRequestWorking must be a boolean.`);
  }
  if (value.pullRequest !== undefined && (typeof value.pullRequest !== 'string' || value.pullRequest.length === 0)) {
    throw new FactoryRuleValidationError(`${label} event pullRequest must be a non-empty string.`);
  }
  return {
    type,
    ...(reason ? { reason } : {}),
    ...(labels ? { labels } : {}),
    ...(assignees ? { assignees } : {}),
    ...(typeof value.pullRequest === 'string' ? { pullRequest: value.pullRequest } : {}),
    ...(typeof value.pullRequestTrusted === 'boolean' ? { pullRequestTrusted: value.pullRequestTrusted } : {}),
    ...(typeof value.actorTrusted === 'boolean' ? { actorTrusted: value.actorTrusted } : {}),
    ...(typeof value.pullRequestWorking === 'boolean' ? { pullRequestWorking: value.pullRequestWorking } : {}),
    ...(value.closedIssue !== undefined ? { closedIssue: closedIssueFacts(value.closedIssue, label) } : {}),
  };
}

const MAX_CHANGED_NAMES = 100;
const MAX_CHANGED_NAME_LENGTH = 500;

function itemChange(value: unknown, label: string): ItemChange | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new FactoryRuleValidationError(`${label} must be an object.`);
  assertExactKeys(value, ['added', 'removed'], label);
  const names = (list: unknown, side: string) => {
    if (!Array.isArray(list) || list.length > MAX_CHANGED_NAMES) {
      throw new FactoryRuleValidationError(`${label} ${side} must be a list of at most ${MAX_CHANGED_NAMES} names.`);
    }
    return list.map(name => boundedString(name, `${label} ${side}`, MAX_CHANGED_NAME_LENGTH));
  };
  return { added: names(value.added, 'added'), removed: names(value.removed, 'removed') };
}

function closedIssueFacts(value: unknown, label: string): NonNullable<BoardEventFacts['closedIssue']> {
  if (!isPlainObject(value)) throw new FactoryRuleValidationError(`${label} event closedIssue must be an object.`);
  assertExactKeys(value, ['phase', 'hasPullRequest'], `${label} event closedIssue`);
  if (value.phase !== null && !isBoardIdentifier(value.phase)) {
    throw new FactoryRuleValidationError(`${label} event closedIssue.phase is invalid.`);
  }
  if (typeof value.hasPullRequest !== 'boolean') {
    throw new FactoryRuleValidationError(`${label} event closedIssue.hasPullRequest must be a boolean.`);
  }
  return { phase: value.phase, hasPullRequest: value.hasPullRequest };
}

function linkedItemReference(value: unknown, field: 'attachTo' | 'closesIssue'): { workItemId: string } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new FactoryRuleValidationError(`Factory linked work item ${field} must be an object.`);
  }
  assertExactKeys(value as Record<string, unknown>, ['workItemId'], `Factory linked work item ${field}`);
  const { workItemId } = value as Record<string, unknown>;
  return { workItemId: boundedString(workItemId, `Factory linked work item ${field}.workItemId`, 128) };
}

export function assertFactoryDecisionTarget(
  decision: FactoryRuleDecision,
  boards: BoardRegistry,
  itemBoard?: string | null,
): void {
  if (decision.type !== 'transition' && decision.type !== 'upsertLinkedWorkItem') return;
  const board = boards.get(decision.board);
  if (!board) throw new FactoryRuleValidationError('Factory decision target board is not installed.');
  if (!Object.hasOwn(board.phases, decision.stage)) {
    throw new FactoryRuleValidationError('Factory decision target phase is not defined on its board.');
  }
  if (decision.type === 'transition' && itemBoard !== undefined && itemBoard !== decision.board) {
    throw new FactoryRuleValidationError('Factory transition cannot change the item board.');
  }
}

const MAX_GOAL_OBJECTIVE_LENGTH = 2_000;
const MAX_GOAL_RUNS = 50;

function invokeSkillGoal(value: unknown): { objective: string; maxRuns?: number } | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) throw new FactoryRuleValidationError('Factory skill goal must be an object.');
  assertExactKeys(value, ['objective', 'maxRuns'], 'Factory skill goal');
  const objective = boundedString(value.objective, 'Factory skill goal objective', MAX_GOAL_OBJECTIVE_LENGTH);
  const { maxRuns } = value;
  if (
    maxRuns !== undefined &&
    (typeof maxRuns !== 'number' || !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > MAX_GOAL_RUNS)
  ) {
    throw new FactoryRuleValidationError('Factory skill goal maxRuns is invalid.');
  }
  return { objective, ...(maxRuns !== undefined ? { maxRuns } : {}) };
}

function optionalBoundedString(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  return boundedString(value, label, max);
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    throw new FactoryRuleValidationError(`${label} is invalid.`);
  }
  return value as T;
}

export function normalizeFactoryRuleJsonValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): FactoryRuleJsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new FactoryRuleValidationError('Rule metadata must contain finite numbers.');
    return value;
  }
  if (depth >= MAX_JSON_DEPTH || (typeof value !== 'object' && !Array.isArray(value))) {
    throw new FactoryRuleValidationError('Rule metadata is not bounded JSON.');
  }
  if (seen.has(value as object)) throw new FactoryRuleValidationError('Rule metadata must not contain cycles.');
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_JSON_COLLECTION_SIZE) {
        throw new FactoryRuleValidationError('Rule metadata contains too many entries.');
      }
      return value.map(entry => normalizeFactoryRuleJsonValue(entry, depth + 1, seen));
    }
    if (!isPlainObject(value)) throw new FactoryRuleValidationError('Rule metadata must use plain objects.');
    const entries = Object.entries(value);
    if (entries.length > MAX_JSON_COLLECTION_SIZE) {
      throw new FactoryRuleValidationError('Rule metadata contains too many fields.');
    }
    const sanitized: Record<string, FactoryRuleJsonValue> = {};
    for (const [key, entry] of entries) {
      const normalizedKey = boundedString(key, 'Rule metadata key', 128, IDENTIFIER_RE);
      sanitized[normalizedKey] = SENSITIVE_KEY_RE.test(normalizedKey)
        ? '[REDACTED]'
        : normalizeFactoryRuleJsonValue(entry, depth + 1, seen);
    }
    return sanitized;
  } finally {
    seen.delete(value as object);
  }
}

function sanitizeMetadata(value: unknown): Record<string, FactoryRuleJsonValue> | undefined {
  if (value === undefined) return undefined;
  const sanitized = normalizeFactoryRuleJsonValue(value);
  if (!isPlainObject(sanitized)) throw new FactoryRuleValidationError('Rule metadata must be an object.');
  if (JSON.stringify(sanitized).length > MAX_METADATA_JSON_LENGTH) {
    throw new FactoryRuleValidationError('Rule metadata is too large.');
  }
  return sanitized;
}

export const DEFAULT_FACTORY_CONFIG_VERSION = 'factory-config-v1';

/** Operator-maintained provenance label stamped on transition audit and deferred-decision rows. */
export function assertFactoryConfigVersion(value: unknown): string {
  return boundedString(value, 'Factory configVersion', MAX_VERSION_LENGTH);
}

function commonCommitFields(value: Record<string, unknown>): { idempotencyKey: string } {
  return {
    idempotencyKey: boundedString(value.idempotencyKey, 'Factory decision idempotencyKey', MAX_IDEMPOTENCY_KEY_LENGTH),
  };
}

export function validateFactoryRuleDecision(value: unknown, causalDepth = 0): FactoryRuleDecision {
  if (causalDepth > MAX_FACTORY_RULE_CAUSAL_DEPTH) {
    throw new FactoryRuleValidationError('Factory rule causal depth exceeded.');
  }
  if (!isPlainObject(value)) throw new FactoryRuleValidationError('Factory rule decision must be an object.');
  const type = value.type;
  if (typeof type !== 'string') throw new FactoryRuleValidationError('Factory rule decision type is required.');

  switch (type) {
    case 'reject': {
      assertExactKeys(value, ['type', 'code', 'reason'], 'Factory reject decision');
      return {
        type,
        code: enumValue(value.code, REJECTION_CODES, 'Factory rejection code'),
        reason: boundedString(value.reason, 'Factory rejection reason', MAX_REASON_LENGTH),
      };
    }
    case 'transition': {
      assertExactKeys(
        value,
        ['type', 'idempotencyKey', 'board', 'stage', 'message', 'reenter', 'afterRun', 'event'],
        'Factory transition decision',
      );
      if (value.reenter !== undefined && typeof value.reenter !== 'boolean') {
        throw new FactoryRuleValidationError('Factory transition reenter must be a boolean.');
      }
      if (value.afterRun !== undefined && typeof value.afterRun !== 'boolean') {
        throw new FactoryRuleValidationError('Factory transition afterRun must be a boolean.');
      }
      let message: { text: string; role?: string } | undefined;
      if (value.message !== undefined) {
        if (!isPlainObject(value.message)) {
          throw new FactoryRuleValidationError('Factory transition message must be an object.');
        }
        assertExactKeys(value.message, ['text', 'role'], 'Factory transition message');
        const role =
          value.message.role === undefined
            ? undefined
            : boundedString(value.message.role, 'Factory transition message role', MAX_ROLE_LENGTH, IDENTIFIER_RE);
        message = {
          text: boundedString(value.message.text, 'Factory transition message text', MAX_MESSAGE_LENGTH),
          ...(role ? { role } : {}),
        };
      }
      return {
        type,
        ...commonCommitFields(value),
        board: boardIdentifier(value.board, 'Factory transition board'),
        stage: boardIdentifier(value.stage, 'Factory transition stage'),
        ...(message ? { message } : {}),
        ...(value.reenter === true ? { reenter: true } : {}),
        ...(value.afterRun === true ? { afterRun: true } : {}),
        ...(value.event !== undefined ? { event: boardEvent(value.event, 'Factory transition') } : {}),
      };
    }
    case 'routeEvent': {
      assertExactKeys(value, ['type', 'idempotencyKey', 'event', 'fromCardSession'], 'Factory routeEvent decision');
      const event = boardEvent(value.event, 'Factory routeEvent');
      if (value.fromCardSession !== undefined && (value.fromCardSession !== true || !isUpdateEvent(event.type))) {
        throw new FactoryRuleValidationError('Factory routeEvent fromCardSession is only true, on an update.');
      }
      return { type, ...commonCommitFields(value), event, ...(value.fromCardSession ? { fromCardSession: true } : {}) };
    }
    case 'signalActivity': {
      assertExactKeys(
        value,
        ['type', 'idempotencyKey', 'event', 'reference', 'url', 'author', 'authorTrusted', 'idleBehavior'],
        'Factory signalActivity decision',
      );
      const url = value.url;
      if (typeof url !== 'string' || url.length > MAX_URL_LENGTH || !/^https?:\/\/\S+$/.test(url)) {
        throw new FactoryRuleValidationError('Factory signalActivity url must be an http(s) URL.');
      }
      if (typeof value.authorTrusted !== 'boolean') {
        throw new FactoryRuleValidationError('Factory signalActivity authorTrusted must be a boolean.');
      }
      const author =
        value.author === undefined
          ? undefined
          : boundedString(value.author, 'Factory signalActivity author', MAX_LOGIN_LENGTH, LOGIN_RE);
      return {
        type,
        ...commonCommitFields(value),
        event: enumValue(value.event, ACTIVITY_EVENTS, 'Factory signalActivity event'),
        reference: boundedString(
          value.reference,
          'Factory signalActivity reference',
          MAX_SOURCE_KEY_LENGTH,
          SOURCE_REFERENCE_RE,
        ),
        url,
        ...(author ? { author } : {}),
        authorTrusted: value.authorTrusted,
        ...(value.idleBehavior === undefined
          ? {}
          : {
              idleBehavior: enumValue(
                value.idleBehavior,
                ['wake', 'persist'] as const,
                'Factory signalActivity idleBehavior',
              ),
            }),
      };
    }
    case 'upsertLinkedWorkItem': {
      assertExactKeys(
        value,
        [
          'type',
          'idempotencyKey',
          'board',
          'source',
          'sourceKey',
          // Decisions saved before claims were dropped still carry it; it is ignored.
          'claimKey',
          'title',
          'description',
          'url',
          'stage',
          'skipRules',
          'attachTo',
          'closesIssue',
          'metadata',
        ],
        'Factory linked work item decision',
      );
      if (value.skipRules !== undefined && typeof value.skipRules !== 'boolean') {
        throw new FactoryRuleValidationError('Factory linked work item skipRules must be a boolean.');
      }
      const url = value.url;
      if (url !== null && (typeof url !== 'string' || url.length > MAX_URL_LENGTH || !/^https?:\/\//.test(url))) {
        throw new FactoryRuleValidationError('Factory linked work item URL is invalid.');
      }
      const metadata = sanitizeMetadata(value.metadata);
      const attachTo = linkedItemReference(value.attachTo, 'attachTo');
      const closesIssue = linkedItemReference(value.closesIssue, 'closesIssue');
      return {
        type,
        ...commonCommitFields(value),
        board: boardIdentifier(value.board, 'Factory linked work item board'),
        source: enumValue(value.source, WORK_ITEM_SOURCES, 'Factory linked work item source'),
        sourceKey: boundedString(value.sourceKey, 'Factory linked work item sourceKey', MAX_SOURCE_KEY_LENGTH),
        title: boundedString(value.title, 'Factory linked work item title', MAX_TITLE_LENGTH),
        ...(value.description === undefined
          ? {}
          : {
              description: boundedString(
                value.description,
                'Factory linked work item description',
                MAX_DESCRIPTION_LENGTH,
              ),
            }),
        url,
        stage: boardIdentifier(value.stage, 'Factory linked work item stage'),
        ...(value.skipRules === true ? { skipRules: true } : {}),
        ...(attachTo ? { attachTo } : {}),
        ...(closesIssue ? { closesIssue } : {}),
        ...(metadata ? { metadata } : {}),
      };
    }
    case 'invokeSkill': {
      assertExactKeys(
        value,
        [
          'type',
          'idempotencyKey',
          'role',
          'skillName',
          'prompt',
          'arguments',
          'precedingMessage',
          'cancelInFlight',
          'startsAfterOwnMove',
          'untrustedPullRequestEvent',
          'resume',
          'goal',
          'agentId',
        ],
        'Factory invoke skill decision',
      );
      // A run activates a skill or carries a prompt, never both: they are two
      // ways to author the same kickoff message, so accepting both would leave
      // the dispatcher picking a winner.
      if ((value.skillName === undefined) === (value.prompt === undefined)) {
        throw new FactoryRuleValidationError('Factory skill invocation needs exactly one of skillName or prompt.');
      }
      const args = optionalBoundedString(value.arguments, 'Factory skill arguments', MAX_ARGUMENTS_LENGTH);
      const precedingMessage = optionalBoundedString(
        value.precedingMessage,
        'Factory skill preceding message',
        MAX_MESSAGE_LENGTH,
      );
      if (value.cancelInFlight !== undefined && typeof value.cancelInFlight !== 'boolean') {
        throw new FactoryRuleValidationError('Factory skill cancelInFlight must be a boolean.');
      }
      if (value.startsAfterOwnMove !== undefined && typeof value.startsAfterOwnMove !== 'boolean') {
        throw new FactoryRuleValidationError('Factory skill startsAfterOwnMove must be a boolean.');
      }
      if (value.untrustedPullRequestEvent !== undefined && typeof value.untrustedPullRequestEvent !== 'boolean') {
        throw new FactoryRuleValidationError('Factory skill untrustedPullRequestEvent must be a boolean.');
      }
      if (value.resume !== undefined && typeof value.resume !== 'boolean') {
        throw new FactoryRuleValidationError('Factory skill resume must be a boolean.');
      }
      // Resume continues an already-active skill by name; a plain prompt run has no
      // skill to resume, so the dispatcher would silently ignore the flag.
      if (value.resume === true && value.skillName === undefined) {
        throw new FactoryRuleValidationError('Factory skill resume requires skillName.');
      }
      const goal = invokeSkillGoal(value.goal);
      const agentId = value.agentId;
      if (agentId !== undefined && !isAgentId(agentId)) {
        throw new FactoryRuleValidationError('Factory skill agent is invalid.');
      }
      return {
        type,
        ...commonCommitFields(value),
        role: boundedString(value.role, 'Factory skill role', MAX_ROLE_LENGTH, IDENTIFIER_RE),
        ...(agentId === undefined ? {} : { agentId }),
        ...(value.skillName === undefined
          ? { prompt: boundedString(value.prompt, 'Factory skill prompt', MAX_MESSAGE_LENGTH) }
          : {
              skillName: boundedString(value.skillName, 'Factory skill name', MAX_SKILL_NAME_LENGTH, SKILL_NAME_RE),
              ...(value.resume === true ? { resume: true } : {}),
            }),
        ...(args ? { arguments: args } : {}),
        ...(precedingMessage ? { precedingMessage } : {}),
        ...(value.cancelInFlight === true ? { cancelInFlight: true } : {}),
        ...(value.startsAfterOwnMove === true ? { startsAfterOwnMove: true } : {}),
        ...(value.untrustedPullRequestEvent === true ? { untrustedPullRequestEvent: true } : {}),
        ...(goal ? { goal } : {}),
      };
    }
    case 'sendMessage': {
      assertExactKeys(
        value,
        [
          'type',
          'idempotencyKey',
          'role',
          'message',
          'priority',
          'idleBehavior',
          'prepareBinding',
          'untrustedPullRequestEvent',
        ],
        'Factory send message decision',
      );
      const priority =
        value.priority === undefined
          ? undefined
          : enumValue(value.priority, ['low', 'medium', 'high', 'urgent'] as const, 'Factory message priority');
      const idleBehavior =
        value.idleBehavior === undefined
          ? undefined
          : enumValue(value.idleBehavior, ['persist', 'wake'] as const, 'Factory message idle behavior');
      if (value.prepareBinding !== undefined && typeof value.prepareBinding !== 'boolean') {
        throw new FactoryRuleValidationError('Factory message prepareBinding must be a boolean.');
      }
      if (value.untrustedPullRequestEvent !== undefined && typeof value.untrustedPullRequestEvent !== 'boolean') {
        throw new FactoryRuleValidationError('Factory message untrustedPullRequestEvent must be a boolean.');
      }
      if (value.prepareBinding === true && value.role === undefined) {
        throw new FactoryRuleValidationError('Factory message prepareBinding requires a role.');
      }
      const role =
        value.role === undefined
          ? undefined
          : boundedString(value.role, 'Factory message role', MAX_ROLE_LENGTH, IDENTIFIER_RE);
      return {
        type,
        ...commonCommitFields(value),
        ...(role ? { role } : {}),
        message: boundedString(value.message, 'Factory message', MAX_MESSAGE_LENGTH),
        ...(priority ? { priority } : {}),
        ...(idleBehavior ? { idleBehavior } : {}),
        ...(value.prepareBinding === true ? { prepareBinding: true } : {}),
        ...(value.untrustedPullRequestEvent === true ? { untrustedPullRequestEvent: true } : {}),
      };
    }
    case 'notify': {
      assertExactKeys(value, ['type', 'idempotencyKey', 'title', 'body', 'level'], 'Factory notify decision');
      const body = optionalBoundedString(value.body, 'Factory notification body', MAX_MESSAGE_LENGTH);
      const level =
        value.level === undefined
          ? undefined
          : enumValue(value.level, ['info', 'warning', 'error'] as const, 'Factory notification level');
      return {
        type,
        ...commonCommitFields(value),
        title: boundedString(value.title, 'Factory notification title', MAX_TITLE_LENGTH),
        ...(body ? { body } : {}),
        ...(level ? { level } : {}),
      };
    }
    case 'dismissStaleReviews': {
      assertExactKeys(
        value,
        [
          'type',
          'idempotencyKey',
          'installationId',
          'repository',
          'pullRequestNumber',
          'approvingReviewId',
          'approvingAuthor',
        ],
        'Factory dismiss stale reviews decision',
      );
      for (const key of ['installationId', 'pullRequestNumber'] as const) {
        if (!Number.isSafeInteger(value[key]) || (value[key] as number) <= 0) {
          throw new FactoryRuleValidationError(`Factory dismiss stale reviews ${key} must be a positive integer.`);
        }
      }
      return {
        type,
        ...commonCommitFields(value),
        installationId: value.installationId as number,
        repository: boundedString(value.repository, 'Factory dismiss stale reviews repository', MAX_TITLE_LENGTH),
        pullRequestNumber: value.pullRequestNumber as number,
        approvingReviewId: boundedString(value.approvingReviewId, 'Factory approving review id', MAX_TITLE_LENGTH),
        approvingAuthor: boundedString(value.approvingAuthor, 'Factory approving review author', MAX_TITLE_LENGTH),
      };
    }
    default:
      throw new FactoryRuleValidationError('Factory rule decision type is unsupported.');
  }
}

export function validateFactoryRuleDecisions(values: readonly unknown[], causalDepth = 0): FactoryCommitDecision[] {
  if (values.length > MAX_JSON_COLLECTION_SIZE) {
    throw new FactoryRuleValidationError('Factory rule produced too many decisions.');
  }
  const decisions: FactoryCommitDecision[] = [];
  for (const value of values) {
    const decision = validateFactoryRuleDecision(value, causalDepth);
    if (decision.type === 'reject') {
      throw new FactoryRuleValidationError('A rejection cannot be persisted with commit decisions.');
    }
    decisions.push(decision);
  }
  const keys = decisions.map(decision => decision.idempotencyKey);
  if (new Set(keys).size !== keys.length) {
    throw new FactoryRuleValidationError('Factory decisions require unique idempotency keys.');
  }
  return decisions;
}
