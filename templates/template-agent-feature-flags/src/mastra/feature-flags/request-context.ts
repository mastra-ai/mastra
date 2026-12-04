import { RequestContext } from '@mastra/core/request-context';
import type { FlagKey, FlagSnapshot } from './resolver.ts';

export type FlagRequestContext = { featureFlags: FlagSnapshot };

export function createFlagRequestContext(snapshot: FlagSnapshot): RequestContext<FlagRequestContext> {
  return new RequestContext<FlagRequestContext>([['featureFlags', snapshot]]);
}

export function readFlag<Key extends FlagKey>(context: RequestContext<FlagRequestContext>, key: Key) {
  return context.get('featureFlags')?.decisions[key];
}
