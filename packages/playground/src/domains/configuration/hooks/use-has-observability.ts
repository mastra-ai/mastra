import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';
import { useMastraPackages } from '@mastra/react/hooks/configuration';
import { useStudioConfig } from '../context/studio-config-state';

const isBoolean = (stored: unknown): stored is boolean => typeof stored === 'boolean';

/**
 * Whether the server records traces. On reload it takes the last known answer for this server at once, so the tabs
 * that depend on it don't move; `isLoading` only while it was never seen and the packages are loading.
 */
export const useHasObservability = () => {
  const { baseUrl } = useStudioConfig();
  const { data, isLoading } = useMastraPackages();

  const loaded = data
    ? Boolean(data.observabilityEnabled ?? data.packages?.some(pkg => pkg.name === '@mastra/observability'))
    : undefined;
  const hasObservability = useLastKnown(`mastra:studio:${baseUrl}:has-observability`, loaded, isBoolean);

  return { hasObservability: hasObservability ?? false, isLoading: hasObservability === undefined && isLoading };
};
