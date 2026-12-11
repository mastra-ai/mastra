/**
 * Factory API operations: one handler per route of the API contract, free of
 * any transport. The HTTP adapter (`./http.ts`) serves each as its API route;
 * the MCP adapter (`./mcp.ts`) offers it as a tool, run in process as the MCP
 * caller. Each declares the access it needs and what a call does, so tool
 * visibility and hints follow from the operation rather than from its path.
 */

import type { RequestContext } from '@mastra/core/request-context';

import type { BoardSnapshot } from '../routes/board-snapshot.js';
import { FACTORY_ROUTE_CONTRACTS } from '../routes/contracts.js';
import type { FactoryRouteContract, FactoryRouteContractKey } from '../routes/contracts.js';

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
}

export interface OperationContext {
  /** Who is calling, when someone is signed in. */
  tenant: { orgId?: string; userId: string } | undefined;
  /** Whether the caller administers the organization. Fails closed. */
  isAdmin(organizationId: string): Promise<boolean>;
  requestContext?: RequestContext;
  /** The `If-None-Match` the caller sent, for answers it revalidates. */
  ifNoneMatch?: string;
}

export type OperationResult =
  | { kind: 'json'; status: number; body: unknown; headers?: Record<string, string> }
  | { kind: 'empty'; status: number; headers?: Record<string, string> }
  /** An answer its reader revalidates by ETag: a 304 over HTTP when it holds it already. */
  | { kind: 'revalidated'; answer: BoardSnapshot };

export function json(body: unknown, status = 200, headers?: Record<string, string>): OperationResult {
  return { kind: 'json', status, body, ...(headers ? { headers } : {}) };
}

export function empty(status = 204, headers?: Record<string, string>): OperationResult {
  return { kind: 'empty', status, ...(headers ? { headers } : {}) };
}

export function revalidated(answer: BoardSnapshot): OperationResult {
  return { kind: 'revalidated', answer };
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
  handle(input: OperationInput, ctx: OperationContext): Promise<OperationResult>;
}

export function defineOperation<K extends FactoryRouteContractKey>(
  key: K,
  operation: Omit<FactoryOperation<K>, 'key' | 'contract'>,
): FactoryOperation<K> {
  return { key, contract: FACTORY_ROUTE_CONTRACTS[key], ...operation };
}
