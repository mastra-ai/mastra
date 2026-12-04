import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';

import { useApiConfig } from '../../../../../../api/config';

const isCount = (stored: unknown): stored is number => Number.isInteger(stored) && (stored as number) >= 0;

/** Whose packs: the person's own, or a Factory's. */
export type PackOwner = { scope: 'user' } | { scope: 'org'; factoryId: string };

/**
 * How many model packs the list held last time, so it loads in its own shape: pass the count once it's known, or
 * `undefined` to read the last one.
 */
export function useLastKnownPackCount(owner: PackOwner, packs: number | undefined) {
  const { baseUrl } = useApiConfig();
  const scope = owner.scope === 'org' ? `org:${owner.factoryId}` : 'user';
  return useLastKnown(`factory:${baseUrl}:modelPacks:${scope}`, packs, isCount);
}
