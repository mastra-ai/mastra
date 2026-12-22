/**
 * Factory API operations: one handler per route of the API contract, free of
 * any transport. The HTTP adapter (`./http.ts`) serves each as its API route;
 * the MCP adapter (`./mcp.ts`) offers it as a tool, run in process as the MCP
 * caller. Each declares the access it needs and what a call does, so tool
 * visibility and hints follow from the operation rather than from its path.
 */

import type { AuditContext } from '@internal/factory-contract';

import type { RequestContext } from '@mastra/core/request-context';
import type { BoardSnapshot } from '../routes/board-snapshot.js';
import { FACTORY_ROUTE_CONTRACTS } from '../routes/contracts.js';
import type { FactoryRouteContract, FactoryRouteContractKey } from '../routes/contracts.js';
import type { AuditActorProfileInput } from '../storage/domains/audit/base.js';
import type { AuditEmitter, EmitAuditInput } from '../storage/domains/audit/domain.js';

/** The least access a caller needs; `handle` may still check more (an admin-only field, a draft). */
export type OperationAccess = 'read' | 'write' | 'admin';

/** What a call does: looks, changes something, or changes something that can't be taken back. */
export type OperationEffect = 'read' | 'change' | 'destructive';

/**
 * What the caller sent, unparsed. The operation parses it with its contract's
 * schemas itself, after the checks that come first (who is asking, which
 * project), so a refusal answers before a malformed field does.
 */
export interface OperationInput {
  param(name: string): string | undefined;
  /** The first value of a query parameter. */
  query(name: string): string | undefined;
  /** Every value of a repeated query parameter. */
  queries(name: string): string[] | undefined;
  /** The JSON body; rejects when there is none or it isn't JSON. */
  json(): Promise<unknown>;
  /** The media type the body was sent as. */
  contentType(): string | undefined;
}

export interface OperationContext {
  /** Who is calling, when someone is signed in. */
  tenant: { orgId?: string; userId: string } | undefined;
  /** False when the Factory runs without sign-in, where everyone may change everything. */
  authEnabled: boolean;
  /** Where the call came in: the HTTP API (the web UI and the CLI), or a tool call over MCP. */
  surface: 'web' | 'mcp';
  /** Whether the caller administers the organization. Fails closed. */
  isAdmin(organizationId: string): Promise<boolean>;
  /** Records an audit event as the caller. */
  audit(emitter: AuditEmitter, input: EmitAuditInput): Promise<void>;
  /** Who the caller is and where they called from, for what an operation records itself. */
  origin(): { actorProfile: AuditActorProfileInput | undefined; context: AuditContext };
  requestContext?: RequestContext;
  /** The `If-None-Match` the caller sent, for answers it revalidates. */
  ifNoneMatch?: string;
}

/** Who is calling and what they may do: the part of an operation's context that helpers shared with plain routes need. */
export type OperationCaller = Pick<OperationContext, 'tenant' | 'authEnabled' | 'isAdmin'>;

export type OperationResult =
  | { kind: 'json'; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'empty'; status: number; headers?: Record<string, string> }
  /** An answer its reader revalidates by ETag: a 304 over HTTP when it holds it already. */
  | { kind: 'revalidated'; answer: BoardSnapshot }
  /** JSON already serialized, sent as is. */
  | { kind: 'text'; status: number; body: string; headers: Record<string, string> }
  /** JSON already serialized, gzipped over HTTP for a reader that accepts it. */
  | { kind: 'compressible'; body: Pick<BoardSnapshot, 'json' | 'gzipped'>; headers: Record<string, string> };

export function json(body: unknown, status = 200, headers?: Record<string, string>): OperationResult {
  return { kind: 'json', status, body, ...(headers ? { headers } : {}) };
}

export function empty(status = 204, headers?: Record<string, string>): OperationResult {
  return { kind: 'empty', status, ...(headers ? { headers } : {}) };
}

export function revalidated(answer: BoardSnapshot): OperationResult {
  return { kind: 'revalidated', answer };
}

export function text(body: string, status: number, headers: Record<string, string>): OperationResult {
  return { kind: 'text', status, body, headers };
}

export function compressible(
  body: Pick<BoardSnapshot, 'json' | 'gzipped'>,
  headers: Record<string, string>,
): OperationResult {
  return { kind: 'compressible', body, headers };
}

/** A refusal thrown from anywhere in an operation; answered as `body` with `status`. */
export class OperationError extends Error {
  readonly status: number;
  readonly body: object;

  constructor(status: number, body: object) {
    super(
      ('message' in body && typeof body.message === 'string' && body.message) ||
        ('error' in body && typeof body.error === 'string' && body.error) ||
        `Request failed with ${status}`,
    );
    this.status = status;
    this.body = body;
  }
}

export interface FactoryOperation<K extends FactoryRouteContractKey = FactoryRouteContractKey> {
  key: K;
  contract: (typeof FACTORY_ROUTE_CONTRACTS)[K] & FactoryRouteContract;
  access: OperationAccess;
  effect: OperationEffect;
  /**
   * What an `admin` operation answers a caller who isn't one, when it says so
   * itself rather than leaving it to the auth gate's refusal.
   */
  adminRefusal?: { error: string; message: string };
  handle(input: OperationInput, ctx: OperationContext): Promise<OperationResult>;
}

export function defineOperation<K extends FactoryRouteContractKey>(
  key: K,
  operation: Omit<FactoryOperation<K>, 'key' | 'contract'>,
): FactoryOperation<K> {
  return { key, contract: FACTORY_ROUTE_CONTRACTS[key], ...operation };
}

/** Whether the caller may change what only admins may: everyone may when sign-in is off. */
export async function canAdminister(ctx: OperationContext, organizationId: string): Promise<boolean> {
  return !ctx.authEnabled || (await ctx.isAdmin(organizationId));
}

/** Refuses with `refusal` unless the caller may change what only admins may. */
export async function requireAdmin(
  ctx: OperationContext,
  organizationId: string,
  refusal: { error: string; message: string },
): Promise<void> {
  if (!(await canAdminister(ctx, organizationId))) throw new OperationError(403, refusal);
}
