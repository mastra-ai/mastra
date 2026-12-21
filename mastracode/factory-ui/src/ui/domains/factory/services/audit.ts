import { isWireAuditPage } from '@internal/factory-contract';
import type { AuditAction, WireAuditPage } from '@mastra/client-js';

import { requestJson } from './request';

/** The most events the audit route returns in one page. */
export const MAX_AUDIT_PAGE_SIZE = 200;

export interface AuditEventsQuery {
  namespaces?: string[];
  actions?: AuditAction[];
  actor?: string;
  actorIds?: string[];
  before?: string;
  limit?: number;
  signal?: AbortSignal;
}

/** One page of a Factory project's audit trail. */
export async function fetchAuditEvents(
  baseUrl: string,
  factoryProjectId: string,
  { namespaces, actions, actor, actorIds, before, limit, signal }: AuditEventsQuery = {},
): Promise<WireAuditPage> {
  const query = new URLSearchParams();
  if (namespaces?.length) query.set('namespaces', namespaces.join(','));
  if (actions?.length) query.set('actions', actions.join(','));
  if (actor) query.set('actor', actor);
  if (actorIds?.length) query.set('actorIds', actorIds.join(','));
  if (before) query.set('before', before);
  if (limit) query.set('limit', String(limit));
  const suffix = query.size > 0 ? `?${query}` : '';
  const data = await requestJson<unknown>(
    `${baseUrl}/web/factory/projects/${encodeURIComponent(factoryProjectId)}/audit${suffix}`,
    { signal },
  );
  if (!isWireAuditPage(data)) throw new Error('Invalid audit event response');
  return data;
}
