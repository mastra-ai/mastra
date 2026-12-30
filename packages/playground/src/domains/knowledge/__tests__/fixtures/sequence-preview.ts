import type {
  KnowledgeGraphResponse,
  KnowledgePageResponse,
  KnowledgeSequenceResponse,
  KnowledgeTreeResponse,
} from '@mastra/client-js';
import { page } from './sequence-explorer';

type Item = KnowledgeSequenceResponse['items'][number];

function step(id: string, extra: Partial<Item> = {}): Item {
  return {
    id,
    sequenceId: 'runbook',
    externalId: id,
    occurredAt: null,
    writtenAt: '2026-11-01T09:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    position: id,
    type: null,
    title: id,
    body: null,
    links: [],
    properties: null,
    pageId: null,
    version: 1,
    placementIdentity: null,
    writtenBy: 'agent',
    stampScopeIds: null,
    ...extra,
  };
}

export const org = page('org', null, { name: 'Acme', address: 'org:acme', childCount: 3 });
// The seed's refund runbook: 7 items in order, the child page placed as the 7th.
export const runbook = page('runbook', 'org', {
  name: 'Refund runbook',
  childCount: 1,
  sequence: { orderBy: 'position', itemCount: 7 },
});
export const approve = page('approve', 'runbook', { name: 'Approve the refund', childCount: 0 });
// A timeline with no child pages: opening it has no level to load.
export const log = page('log', 'org', {
  name: 'Release log',
  childCount: 0,
  sequence: { orderBy: 'timeline', itemCount: 2 },
});
export const plain = page('plain', 'org', { name: 'Plain', body: 'Just a page', childCount: 0 });

export const steps = ['Check the order', 'Under 90 days', 'Issue it', 'Mark pending', 'Tell the customer'].map(
  (title, index) => step(`s${index + 1}`, { title }),
);
export const approveStep = step('page:approve', { title: 'Approve the refund', pageId: 'approve' });
export const releases = [
  step('r2', { sequenceId: 'log', occurredAt: '2026-11-02T12:00:00.000Z', type: 'deploy', title: 'Deploy 1.84' }),
  step('r1', { sequenceId: 'log', occurredAt: '2026-11-01T12:00:00.000Z', title: 'Deploy 1.83' }),
];

export const previewGraph: KnowledgeGraphResponse = {
  pages: [org, runbook, log, plain, approve],
  edges: [],
  outsideIds: [],
  pinnedIds: [],
  truncated: true,
};

const children: Record<string, KnowledgeTreeResponse['pages']> = { org: [runbook, log, plain], runbook: [approve] };

export function treeResponse(parentId: string | null): KnowledgeTreeResponse {
  return { pages: parentId === null ? [org] : (children[parentId] ?? []), truncated: false };
}

/** Like the server's page read: the sequence comes beside the page, not on it. */
export function previewPageResponse(pageId: string): KnowledgePageResponse | null {
  const target = [runbook, log, plain, approve].find(candidate => candidate.id === pageId);
  if (!target) return null;
  const { sequence, ...bare } = target;
  return {
    page: bare,
    notes: [],
    ancestors: [org],
    related: [],
    pin: null,
    mentionedBy: [],
    ...(sequence ? { sequence: { orderBy: sequence.orderBy, itemSchema: null } } : {}),
  };
}
