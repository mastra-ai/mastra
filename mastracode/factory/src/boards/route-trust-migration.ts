import {
  MAX_CONDITIONS_PER_GROUP,
  MAX_RULE_GROUP_DEPTH,
  requiresTrusted,
  SETTLING_PULL_REQUEST_EVENTS,
  testsField,
} from '@internal/factory-contract';
import type { RouteEvent, RuleCondition, RuleGroup } from '@internal/factory-contract';

/**
 * Key the trust migration is recorded under on a project's route lock row, so it runs once.
 */
export const PULL_REQUEST_TRUST_MIGRATION = 'pull-request-trust-conditions';

/**
 * Pull request events the dispatcher held any run for unless a trusted actor sent them: every one
 * that doesn't settle the pull request.
 */
const TRUSTED_ACTOR_EVENTS: readonly RouteEvent[] = [
  'pull_request.opened',
  'pull_request.reopened',
  'pull_request.updated',
  'pull_request.synchronized',
  'pull_request.review_requested',
];

/**
 * Card-move rules once decided outsiders' pull requests through hidden gates: a rule stored before
 * rules named trust (`gated`) skipped an outside author's pull request on an issue's card, and the
 * dispatcher held any run an untrusted actor's pull request event queued for a person. Rules decide
 * on their own now, so this writes both gates into the rule's conditions, where an admin sees them:
 *
 * - a gated rule only matches an unsettling pull request event on the pull request's own card, or
 *   for a trusted author's pull request;
 * - a rule on any other unsettling pull request event but an opening only matches a trusted actor's;
 * - a rule on a push leaves a card in a resting phase (`restingPhases` of the rule's board) alone,
 *   as the push handler did: no review pass has started there yet. Added whatever `card.phase`
 *   conditions the rule has, since one of them may name a resting phase.
 *
 * Each only narrows the rule for the events it gated, and is left out when the rule already
 * demands it. Returns the new conditions, or undefined when the rule needs none.
 */
export function withPullRequestTrustConditions(route: {
  on: readonly RouteEvent[];
  when: RuleGroup | null;
  gated: boolean;
  restingPhases: readonly string[];
}): RuleGroup | undefined {
  const added: Array<RuleCondition | RuleGroup> = [];

  const gatedEvents = route.on.filter(
    event => event.startsWith('pull_request.') && !SETTLING_PULL_REQUEST_EVENTS.has(event),
  );
  if (route.gated && gatedEvents.length > 0 && !testsField(route.when, 'pullRequest.trusted')) {
    added.push(
      onlyFor(route.on, gatedEvents, [
        { field: 'source.kind', operator: 'equals', value: 'pull_request' },
        { field: 'pullRequest.trusted', operator: 'equals', value: true },
      ]),
    );
  }

  const actorEvents = route.on.filter(event => TRUSTED_ACTOR_EVENTS.includes(event));
  if (actorEvents.length > 0 && !requiresTrusted(route.when, 'actor.trusted')) {
    added.push(onlyFor(route.on, actorEvents, [{ field: 'actor.trusted', operator: 'equals', value: true }]));
  }

  if (route.on.includes('pull_request.synchronized') && route.restingPhases.length > 0) {
    added.push(
      onlyFor(
        route.on,
        ['pull_request.synchronized'],
        [{ field: 'card.phase', operator: 'not_in', value: [...route.restingPhases] }],
      ),
    );
  }

  if (added.length === 0) return undefined;
  if (!route.when) return { operator: 'AND', conditions: added };
  if (route.when.operator === 'AND') return { operator: 'AND', conditions: [...route.when.conditions, ...added] };
  return { operator: 'AND', conditions: [route.when, ...added] };
}

/**
 * Whether `group` is within the depth and size limits the rule API accepts, so an admin can still
 * edit the rule it is written to.
 */
export function fitsRuleGroupLimits(group: RuleGroup, depth = 1): boolean {
  if (depth > MAX_RULE_GROUP_DEPTH || group.conditions.length > MAX_CONDITIONS_PER_GROUP) return false;
  return group.conditions.every(member => !('conditions' in member) || fitsRuleGroupLimits(member, depth + 1));
}

/**
 * Any of `alternatives` must hold on `events`; a rule that listens on other events too keeps
 * matching those as it did (an arrival has no `event.type`, so `not_in` lets it through). A rule on
 * `pull_request.opened` also files new pull requests, so it always keeps that way through.
 */
function onlyFor(
  on: readonly RouteEvent[],
  events: readonly RouteEvent[],
  alternatives: RuleCondition[],
): RuleCondition | RuleGroup {
  const branches: RuleCondition[] =
    events.length === on.length && !events.includes('pull_request.opened')
      ? alternatives
      : [{ field: 'event.type', operator: 'not_in', value: [...events] }, ...alternatives];
  return branches.length === 1 ? branches[0]! : { operator: 'OR', conditions: branches };
}
