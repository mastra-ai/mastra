import { MODEL_DEFAULTS_ANCHORS, ModelRoutingView, ProviderList } from '@mastra/playground-ui/domains/factory';
import { useLocation } from 'react-router';

import {
  useFactoryProjectQuery,
  usePendingFactoryModelScope,
  useSetFactoryModelScopeMutation,
} from '../../../../../../hooks/useFactoryDefaultModel';
import { FactoryModelPacks } from '../packs/FactoryModelPacks';
import { PersonalModelPacks } from '../packs/PersonalModelPacks';
import { ProviderList as FactoryProviderList } from '../providers/ProviderList';
import { savedModelScope } from './model-routes';
import { ModelRoutingChangeDialog } from './ModelRoutingChangeDialog';

// Keyed by Factory so a pending request is dropped on a Factory switch and never saves or reopens elsewhere.
export function ModelRoutingSection({ factoryId }: { factoryId: string }) {
  return <FactoryModelRouting key={factoryId} factoryId={factoryId} />;
}

/** The Factory's model routing: the shared view over the Factory's saved routing, its packs and its providers. */
function FactoryModelRouting({ factoryId }: { factoryId: string }) {
  const projectQuery = useFactoryProjectQuery(factoryId);
  const { mutateAsync: setModelScope } = useSetFactoryModelScopeMutation(factoryId);
  const hash = useLocation().hash.slice(1);
  const openedDefaults = (['personal', 'factory'] as const).find(d => MODEL_DEFAULTS_ANCHORS[d] === hash);

  return {
    scope: modelScope,
    loading: projectQuery.isPending,
    pending: saving,
    error: error?.message,
    onPickScope: pickScope,
    openedDefaults,
    providersSkeleton: <ProviderRowsSkeleton />,
    personal: { packs: <PersonalModelPacks />, providers: <ProviderList credentialScope="user" /> },
    factory: {
      packs: <FactoryModelPacks factoryId={factoryId} />,
      providers: <ProviderList credentialScope="org" />,
    },
    children: modelScope && (
      <ModelRoutingChangeDialog
        from={modelScope}
        to={requestedScope}
        onConfirm={confirmScope}
        onCancel={() => setRequestedScope(undefined)}
      />
    ),
  };
}
