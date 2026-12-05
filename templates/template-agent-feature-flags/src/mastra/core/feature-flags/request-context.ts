import { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import type { FlagKey, FlagSnapshot } from './resolver.ts';

export type FlagRequestContext = { featureFlags: FlagSnapshot; protectedActionAuthority?: object };

// Values submitted as JSON cannot authorize dynamic agent or tool behavior.
const trustedSnapshots = new WeakSet<FlagSnapshot>();

function isTrustedSnapshot(snapshot: unknown): snapshot is FlagSnapshot {
  return typeof snapshot === 'object' && snapshot !== null && trustedSnapshots.has(snapshot as FlagSnapshot);
}

export const flagRequestContextSchema = z.looseObject({
  featureFlags: z
    .unknown()
    .refine((snapshot): boolean => isTrustedSnapshot(snapshot), 'A trusted feature flag snapshot is required.'),
});

export function createFlagRequestContext(snapshot: FlagSnapshot): RequestContext<FlagRequestContext> {
  trustedSnapshots.add(snapshot);
  return new RequestContext<FlagRequestContext>([['featureFlags', snapshot]]);
}

export function readFlag<Key extends FlagKey>(context: Pick<RequestContext, 'getRaw'>, key: Key) {
  const snapshot = context.getRaw('featureFlags');
  return isTrustedSnapshot(snapshot) ? snapshot.decisions[key] : undefined;
}
