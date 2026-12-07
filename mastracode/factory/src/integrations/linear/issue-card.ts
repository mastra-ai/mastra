/**
 * What makes a card a Linear issue's card: its source key, title and metadata,
 * and how a project's cards are searched for the one tracking an issue. Linear
 * intake and `factory_create_work_item` share these so a card filed either way
 * is the one the other finds.
 */

import type { FactoryLinearRuleContext } from '@internal/factory-contract';
import type { IntakeIssueDetail } from '../../capabilities/intake.js';
import type { Card } from '../../storage/domains/work-items/base.js';
import type { LinearIntegration } from './integration.js';
import type { LinearIssueIngress } from './rules.js';

/** The external id a Linear issue's card is filed under. */
export function linearIssueSourceKey(identifier: string): string {
  return `linear:${identifier}`;
}

export function linearIssueCardTitle(issue: Pick<LinearIssueIngress, 'identifier' | 'title'>): string {
  return `${issue.identifier}: ${issue.title}`;
}

export function linearIssueCardMetadata(issue: FactoryLinearRuleContext['issue']) {
  return {
    linearIssueId: issue.id,
    ...(issue.projectId ? { linearProjectId: issue.projectId } : {}),
    identifier: issue.identifier,
    sourceCreatedAt: issue.createdAt,
    linearState: issue.state,
    linearStateType: issue.stateType,
    linearPriority: issue.priorityLabel,
    linearAssignee: issue.assignee,
    linearCreator: issue.creator,
    linearTeam: issue.team,
    labels: [...issue.labels] as string[],
    ...(issue.assignee ? { assignee: issue.assignee } : {}),
    ...(issue.creator ? { creator: issue.creator, author: issue.creator } : {}),
  };
}

/**
 * The project's card for a Linear issue. The identifier finds the card filed
 * under it; after Linear renamed the identifier, the stable issue id finds it,
 * preferring a live card over finished ones. A card under the identifier that
 * knows another issue id is another workspace's issue.
 */
export function findLinearIssueCard(
  items: readonly Card[],
  issue: Pick<LinearIssueIngress, 'id' | 'identifier'>,
  isTerminal: (card: Card) => boolean,
): Card | undefined {
  const sourceKey = linearIssueSourceKey(issue.identifier);
  const byIdentifier = items.findLast(item => item.externalSource?.externalId === sourceKey);
  const knownIssueId = byIdentifier?.workItem.metadata?.linearIssueId;
  if (byIdentifier && !(typeof knownIssueId === 'string' && knownIssueId.length > 0 && knownIssueId !== issue.id)) {
    return byIdentifier;
  }
  const byIssueId = items.filter(item => item.workItem.metadata?.linearIssueId === issue.id);
  return byIssueId.find(item => !isTerminal(item)) ?? byIssueId[0];
}

export type LinearIssueLookupResult =
  { status: 'found'; issue: IntakeIssueDetail } | { status: 'not_connected' } | { status: 'not_found' };

/** Reads one Linear issue through an organization's Linear connection. */
export interface LinearIssueLookup {
  getIssue(orgId: string, issueRef: string): Promise<LinearIssueLookupResult>;
}

export function createLinearIssueLookup(
  linear: Pick<LinearIntegration, 'loadConnection' | 'getFreshAccessToken' | 'intake'>,
): LinearIssueLookup {
  return {
    async getIssue(orgId, issueRef) {
      const connection = await linear.loadConnection(orgId);
      if (!connection) return { status: 'not_connected' };
      const accessToken = await linear.getFreshAccessToken(connection);
      const issue = await linear.intake.getIssue({ connection: { type: 'oauth', accessToken }, issueId: issueRef });
      return issue ? { status: 'found', issue } : { status: 'not_found' };
    },
  };
}
