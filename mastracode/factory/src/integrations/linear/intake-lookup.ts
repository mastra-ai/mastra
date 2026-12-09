import { externalSourceForWorkItem } from '@internal/factory-contract';
import { cardRuleFacts } from '../../boards/card-facts.js';
import type { IntakeItemLookup } from '../../boards/intake-lookup.js';
import { issueToIngress } from './intake-discovery.js';
import {
  createLinearIssueLookup,
  findLinearIssueCard,
  linearIssueCardMetadata,
  linearIssueCardTitle,
  linearIssueSourceKey,
} from './issue-card.js';
import type { LinearIssueSource } from './issue-card.js';

const LINEAR_KEY = /^[A-Z][A-Z0-9_]*-\d+$/i;
const LINEAR_UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** The issue a reference names: a linear.app link (with its workspace), a key or a UUID. */
function parseLinearReference(reference: string): { issueRef: string; workspace?: string } | undefined {
  const trimmed = reference.trim();
  if (LINEAR_KEY.test(trimmed) || LINEAR_UUID.test(trimmed)) return { issueRef: trimmed };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.hostname.toLowerCase() !== 'linear.app') return undefined;
  const [workspace, kind, identifier] = url.pathname.split('/').filter(Boolean);
  if (!workspace || kind !== 'issue' || !identifier || !LINEAR_KEY.test(identifier)) return undefined;
  return { issueRef: identifier, workspace };
}

function workspaceOf(url: string): string | undefined {
  try {
    return new URL(url).pathname.split('/').filter(Boolean)[0]?.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Reads a Linear issue through the organization's Linear connection (OSS OAuth or Platform
 * connect), for the intake tester and for linking a card filed by hand. A link is read only in
 * the workspace it names; a bare key several connected workspaces hold is refused. The card it
 * describes is the one Linear intake files, so a later sync finds it.
 */
export function linearIntakeLookup(linear: LinearIssueSource): IntakeItemLookup {
  const issues = createLinearIssueLookup(linear);
  return {
    async lookup(scope, reference) {
      const parsed = parseLinearReference(reference);
      if (!parsed) return undefined;
      const { issueRef, workspace } = parsed;
      const result = await issues.getIssue(scope.orgId, issueRef, workspace ? { workspace } : {});
      if (result.status === 'not_connected') return { status: 'not_linked' };
      if (result.status === 'ambiguous') {
        return {
          status: 'refused',
          message: `${issueRef} exists in more than one connected Linear workspace; pass the issue link or UUID.`,
        };
      }
      if (result.status === 'not_found') return { status: 'not_found' };
      // One OAuth workspace per connection: a link naming another workspace isn't this issue.
      if (workspace && workspaceOf(result.issue.url) !== workspace.toLowerCase()) return { status: 'not_found' };

      const ingress = issueToIngress(result.issue);
      const title = linearIssueCardTitle(ingress);
      const externalSource = externalSourceForWorkItem(
        'linear-issue',
        linearIssueSourceKey(ingress.identifier),
        ingress.url,
      );
      const metadata = linearIssueCardMetadata(ingress);
      return {
        status: 'found',
        title,
        url: ingress.url,
        facts: cardRuleFacts({ title, metadata, externalSource }),
        kind: 'issue',
        filing: { description: result.issue.description, externalSource, metadata },
        matchCard(cards, isTerminal) {
          const card = findLinearIssueCard(cards, ingress, isTerminal);
          // A finished card is still the issue's card, as it is for sync.
          if (card) return { status: 'tracked', card };
          const sameKey = cards.findLast(item => item.externalSource?.externalId === externalSource.externalId);
          const knownIssueId = sameKey?.workItem.metadata?.linearIssueId;
          if (sameKey && typeof knownIssueId === 'string' && knownIssueId !== ingress.id) {
            return {
              status: 'conflict',
              message: `Card "${sameKey.title}" (${sameKey.id}) already tracks a different Linear issue with key ${ingress.identifier}, from another workspace. This project files one card per Linear key.`,
            };
          }
          return undefined;
        },
      };
    },
  };
}
