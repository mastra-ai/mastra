import { Txt } from '@mastra/playground-ui/components/Txt';
import {
  MODEL_DEFAULTS_ANCHORS,
  ModelRoutingView,
  ModelRoutingViewError,
  ModelRoutingViewSkeleton,
  ProviderListSkeleton,
} from '@mastra/playground-ui/domains/factory';
import { useState } from 'react';
import { useLocation } from 'react-router';

import {
  useFactoryProjectQuery,
  usePendingFactoryModelScope,
  useSetFactoryModelScopeMutation,
} from '../../../../../../hooks/useFactoryDefaultModel';
import { FactoryModelPacks } from '../packs/FactoryModelPacks';
import { PersonalModelPacks } from '../packs/PersonalModelPacks';
import { useLastKnownPackCount } from '../packs/useLastKnownPackCount';
import { ProviderList as FactoryProviderList } from '../providers/ProviderList';
import type { FactoryModelScope } from '../../../../workspaces/services/github';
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
  // This view's own save keeps the switch enabled (the view marks it busy), so focus stays on it.
  const pendingScope = usePendingFactoryModelScope(factoryId);
  const [savingHere, setSavingHere] = useState(false);
  // Each pack list's shape last time, read here so the section's skeleton holds both lists at their own height.
  const personalPacks = useLastKnownPackCount({ scope: 'user' }, undefined);
  const factoryPacks = useLastKnownPackCount({ scope: 'org', factoryId }, undefined);
  const changeScope = (next: FactoryModelScope) => {
    setSavingHere(true);
    return setModelScope(next).finally(() => setSavingHere(false));
  };
  const hash = useLocation().hash.slice(1);
  const openedDefaults = (['personal', 'factory'] as const).find(d => MODEL_DEFAULTS_ANCHORS[d] === hash);

  if (projectQuery.isPending) {
    return (
      <ModelRoutingViewSkeleton
        providers={<ProviderListSkeleton rows={1} />}
        packs={{ personal: personalPacks, factory: factoryPacks }}
      />
    );
  }
  if (!projectQuery.data) {
    return <ModelRoutingViewError error={projectQuery.error} onRetry={() => void projectQuery.refetch()} />;
  }

  return (
    <>
      {/* A failed refresh keeps the routing on screen, with any drawer or dialog open in it. */}
      {projectQuery.error && (
        <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
          {projectQuery.error.message}
        </Txt>
      )}
      <ModelRoutingView
        scope={pendingScope ?? savedModelScope(projectQuery.data)}
        onChangeScope={pendingScope && !savingHere ? undefined : changeScope}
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
    </>
  );
}
