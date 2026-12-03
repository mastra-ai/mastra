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
  // A save started before the page left this Factory and came back: show where it goes, and take no other change.
  const pendingScope = usePendingFactoryModelScope(factoryId);
  const hash = useLocation().hash.slice(1);
  const openedDefaults = (['personal', 'factory'] as const).find(d => MODEL_DEFAULTS_ANCHORS[d] === hash);

  if (projectQuery.isPending) return <ModelRoutingView.Skeleton providers={<ProviderList.Skeleton />} />;
  if (projectQuery.error) {
    return <ModelRoutingView.Error error={projectQuery.error} onRetry={() => void projectQuery.refetch()} />;
  }

  return (
    <ModelRoutingView
      scope={pendingScope ?? savedModelScope(projectQuery.data)}
      onChangeScope={pendingScope ? undefined : setModelScope}
      confirmChange={({ from, to, onConfirm, onCancel }) => (
        <ModelRoutingChangeDialog from={from} to={to} onConfirm={onConfirm} onCancel={onCancel} />
      )}
      openedDefaults={openedDefaults}
      personal={{ packs: <PersonalModelPacks />, providers: <FactoryProviderList credentialScope="user" /> }}
      factory={{
        packs: <FactoryModelPacks factoryId={factoryId} />,
        providers: <FactoryProviderList credentialScope="org" />,
      }}
    />
  );
}
