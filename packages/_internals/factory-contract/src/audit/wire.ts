import { isAuditActorType } from './actors.js';
import type { AuditActorType } from './actors.js';
import type { AuditEventRow, AuditTarget } from './event.js';

export interface WireAuditActor {
  id: string;
  name: string;
  avatarUrl?: string;
}

/** An `AuditEventRow` as the list route sends it: the date as ISO text, tenancy and request context left behind. */
export interface WireAuditEvent {
  id: string;
  actorId: string;
  actorType: AuditActorType;
  action: string;
  targets: AuditTarget[];
  metadata: Record<string, unknown>;
  occurredAt: string;
}

export interface WireAuditPage {
  events: WireAuditEvent[];
  actors: Record<string, WireAuditActor>;
  nextCursor?: string;
}

export function toWireAuditEvent(row: AuditEventRow): WireAuditEvent {
  return {
    id: row.id,
    actorId: row.actorId,
    actorType: row.actorType,
    action: row.action,
    targets: row.targets,
    metadata: row.metadata,
    occurredAt: row.occurredAt.toISOString(),
  };
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isAuditTarget(value: unknown): value is AuditTarget {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return (
    'type' in value &&
    typeof value.type === 'string' &&
    'id' in value &&
    typeof value.id === 'string' &&
    (!('name' in value) || isOptionalString(value.name))
  );
}

function isWireAuditActor(value: unknown): value is WireAuditActor {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return (
    'id' in value &&
    typeof value.id === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    (!('avatarUrl' in value) || isOptionalString(value.avatarUrl))
  );
}

function isAuditEvent(value: unknown): value is WireAuditEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return (
    'id' in value &&
    typeof value.id === 'string' &&
    'actorId' in value &&
    typeof value.actorId === 'string' &&
    'actorType' in value &&
    isAuditActorType(value.actorType) &&
    'action' in value &&
    typeof value.action === 'string' &&
    'targets' in value &&
    Array.isArray(value.targets) &&
    value.targets.every(isAuditTarget) &&
    'metadata' in value &&
    typeof value.metadata === 'object' &&
    value.metadata !== null &&
    !Array.isArray(value.metadata) &&
    'occurredAt' in value &&
    typeof value.occurredAt === 'string'
  );
}

/** Whether an audit list reply has the shape `WireAuditPage` promises, so a malformed page is refused rather than drawn. */
export function isWireAuditPage(value: unknown): value is WireAuditPage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return (
    'events' in value &&
    Array.isArray(value.events) &&
    value.events.every(isAuditEvent) &&
    'actors' in value &&
    typeof value.actors === 'object' &&
    value.actors !== null &&
    !Array.isArray(value.actors) &&
    Object.values(value.actors).every(isWireAuditActor) &&
    (!('nextCursor' in value) || isOptionalString(value.nextCursor))
  );
}
