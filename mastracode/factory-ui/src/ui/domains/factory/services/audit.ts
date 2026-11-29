import { isWireAuditPage } from '@internal/factory-contract';
import type {
  AuditAction,
  AuditTarget,
  WireAuditActor,
  WireAuditEvent,
  WireAuditPage,
} from '@internal/factory-contract';

export type { AuditTarget };
export type AuditActorProfile = WireAuditActor;
export type AuditEvent = WireAuditEvent;
export type AuditEventPage = WireAuditPage;

async function throwRequestError(res: Response): Promise<never> {
  let message = `Request failed (${res.status})`;
  try {
    const body: unknown = await res.json();
    if (typeof body === 'object' && body !== null) {
      if ('message' in body && typeof body.message === 'string') message = body.message;
      else if ('error' in body && typeof body.error === 'string') message = body.error;
    }
  } catch {}
  throw new Error(message);
}

export const MAX_AUDIT_PAGE_SIZE = 200;

export async function fetchAuditEvents(
  baseUrl: string,
  factoryProjectId: string,
  options: {
    namespaces?: string[];
    actions?: AuditAction[];
    actor?: string;
    actorIds?: string[];
    before?: string;
    limit?: number;
    signal?: AbortSignal;
  } = {},
): Promise<AuditEventPage> {
  const query = new URLSearchParams();
  if (options.namespaces && options.namespaces.length > 0) query.set('namespaces', options.namespaces.join(','));
  if (options.actions && options.actions.length > 0) query.set('actions', options.actions.join(','));
  if (options.actor) query.set('actor', options.actor);
  if (options.actorIds && options.actorIds.length > 0) query.set('actorIds', options.actorIds.join(','));
  if (options.before) query.set('before', options.before);
  if (options.limit) query.set('limit', String(options.limit));
  const qs = query.size > 0 ? `?${query}` : '';
  const res = await fetch(`${baseUrl}/web/factory/projects/${encodeURIComponent(factoryProjectId)}/audit${qs}`, {
    headers: { Accept: 'application/json' },
    credentials: 'include',
    signal: options.signal,
  });
  if (!res.ok) return throwRequestError(res);

  const data: unknown = await res.json();
  if (!isWireAuditPage(data)) throw new Error('Invalid audit event response');
  return data;
}
