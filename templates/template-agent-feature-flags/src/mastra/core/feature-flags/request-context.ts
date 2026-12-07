import { RequestContext } from '@mastra/core/request-context';
import { z } from 'zod';
import type { FlagKey, FlagSnapshot } from './resolver.ts';

export type FlagRequestContext = { featureFlags: FlagSnapshot; protectedActionAuthority?: object };

// Values submitted as JSON cannot authorize dynamic agent or tool behavior.
const trustedSnapshots = new WeakSet<FlagSnapshot>();

function isTrustedSnapshot(snapshot: unknown): snapshot is FlagSnapshot {
  return typeof snapshot === 'object' && snapshot !== null && trustedSnapshots.has(snapshot as FlagSnapshot);
}

/** Accepts a request context carrying a snapshot registered by the server process. */
export const flagRequestContextSchema = z.looseObject({
  featureFlags: z
    .unknown()
    .refine((snapshot): boolean => isTrustedSnapshot(snapshot), 'A trusted feature flag snapshot is required.'),
});

/** Registers a server-resolved snapshot and passes it to Mastra agents and tools for this execution. */
export function createFlagRequestContext(snapshot: FlagSnapshot): RequestContext<FlagRequestContext> {
  trustedSnapshots.add(snapshot);
  return new RequestContext<FlagRequestContext>([['featureFlags', snapshot]]);
}

type SnapshotValues = { readonly decisions: Readonly<Record<string, { readonly value: unknown } | undefined>> };
/** Input accepted by flag readers during route selection or dynamic Mastra configuration. */
export type FlagSource = SnapshotValues | Pick<RequestContext, 'getRaw'>;

/** Reads a decision from a snapshot or from the trusted snapshot in a Mastra request context. */
export function flagValue(source: FlagSource, key: string): unknown {
  if ('getRaw' in source) {
    const snapshot = source.getRaw('featureFlags');
    const decisions: SnapshotValues['decisions'] | undefined = isTrustedSnapshot(snapshot)
      ? snapshot.decisions
      : undefined;
    return decisions?.[key]?.value;
  }
  return source.decisions[key]?.value;
}

/** Returns the typed decision and provenance when the context contains a registered snapshot. */
export function readFlag<Key extends FlagKey>(context: Pick<RequestContext, 'getRaw'>, key: Key) {
  const snapshot = context.getRaw('featureFlags');
  return isTrustedSnapshot(snapshot) ? snapshot.decisions[key] : undefined;
}
