import { getBuiltinBuildModel } from '@mastra/code-sdk/onboarding/builtin-model-packs';
import { useState } from 'react';
import type { ProviderInfo } from '../../../../api/types';
import type { OnboardingDraftModel } from '../services/onboardingFlow';
import { useAccountSource } from './useAccountSource';
import type { AccountSourceChoice } from './useAccountSource';
import { useProviderConnection } from './useProviderConnection';
import type { ProviderConnection, ProviderSelection } from './useProviderConnection';
import { useProviderModels } from './useProviderModels';
import type { ProviderModels } from './useProviderModels';

/** A restored choice that no longer resolves: its provider's connection changed, or the provider is gone. */
export interface OnboardingLostConnection {
  providerId: string;
  /** The provider left the provider list (e.g. a deleted custom provider), so it can't be connected again. */
  removed: boolean;
}

/** One account (company or personal) with its connected provider and chosen model. */
export interface OnboardingModelLane {
  connection: ProviderConnection;
  /** Whether the lane is on the Mastra Gateway or the user's own provider, when it offers the gateway. */
  source: AccountSourceChoice;
  connectedProvider?: ProviderInfo;
  catalog: ProviderModels;
  /** The model shown in the picker: the saved pick while it still exists, else the suggestion. */
  modelId?: string;
  /** What Create submits for this lane, once a provider is connected and a model resolves. */
  choice?: OnboardingDraftModel;
  /** Set while the lane still holds a restored choice that no longer connects, so it can be explained. */
  lostConnection?: OnboardingLostConnection;
  /**
   * The lane is on a Mastra Gateway the user may connect but hasn't yet: Create connects it first, so the
   * lane already counts as ready, on the gateway's recommended model.
   */
  connectsOnCreate: boolean;
  /** The saved model is gone from the connected provider's catalog. */
  pickUnavailable: boolean;
  pickModel: (modelId: string) => void;
}

/** The model the user explicitly picked for this provider, if any. */
function savedPick(saved: OnboardingDraftModel | undefined, providerId: string | undefined): string | undefined {
  if (!saved?.modelId) return undefined;
  if (saved.providerId !== providerId) return undefined;
  return saved.modelId;
}

function resolveModelId(catalog: ProviderModels, pickedId: string | undefined): string | undefined {
  if (!pickedId) return catalog.suggestedModelId;
  return catalog.models.find(model => model.id === pickedId)?.id;
}

/**
 * Only a saved choice can be lost, and only while the lane still holds it: once the user picks or clears a
 * provider, the old choice is no longer theirs to explain. A choice is saved only after it connected, so a
 * saved provider that no longer connects (or left the list) always changed since the user chose it.
 */
function lostConnection(
  restored: OnboardingDraftModel | undefined,
  connection: ProviderConnection,
): OnboardingLostConnection | undefined {
  if (!restored || connection.isPending || connection.catalogError || connection.connected) return undefined;
  const stillRestored = connection.selectedProviderId === restored.providerId && connection.method === restored.method;
  if (!stillRestored) return undefined;
  return { providerId: restored.providerId, removed: !connection.provider };
}

/**
 * Whether Create may connect the lane's gateway itself: the lane is on the gateway tab with nothing else
 * selected, the gateway isn't connected for this account, this user may connect it, it has a recommended
 * model to start on, and no connect is already on its way.
 */
function gatewayConnectsOnCreate(
  connection: ProviderConnection,
  source: AccountSourceChoice,
  offersGateway: boolean,
): boolean {
  const gateway = offersGateway ? connection.gatewayProvider : undefined;
  if (!gateway || source.source !== 'gateway') return false;
  if (connection.isPending || connection.catalogError || connection.pending) return false;
  if (connection.selectedProviderId && connection.selectedProviderId !== gateway.provider) return false;
  if (connection.isConfigured(gateway, 'api_key') || !connection.canConfigure(gateway, 'api_key')) return false;
  return getBuiltinBuildModel(gateway.provider) !== undefined;
}

export function useOnboardingModelLane({
  scope,
  saved,
  offersGateway = true,
  onSave,
}: {
  scope: 'org' | 'user';
  /** False when this account pays itself, so the organization-billed gateway doesn't fit it. */
  offersGateway?: boolean;
  saved?: OnboardingDraftModel;
  onSave: (next?: OnboardingDraftModel) => void;
}): OnboardingModelLane {
  const [restored] = useState(saved);
  const connection = useProviderConnection({
    scope,
    initialSelection: saved,
    // A new provider starts without an explicit model, so the catalog suggestion applies; re-picking the
    // lane's own provider and method keeps the model the user chose for it.
    onSelectionChange: next => {
      if (!next) return onSave(undefined);
      const repicked = next.providerId === saved?.providerId && next.method === saved.method;
      onSave({ ...next, modelId: repicked ? saved.modelId : '' });
    },
  });
  const source = useAccountSource(connection, { offersGateway });
  const connectsOnCreate = gatewayConnectsOnCreate(connection, source, offersGateway);
  const connectedProvider = connection.connected ? connection.provider : undefined;
  const catalog = useProviderModels(connectedProvider?.provider, scope);
  const pickedId = savedPick(saved, connectedProvider?.provider);
  const modelId = resolveModelId(catalog, pickedId);
  const selection: ProviderSelection | undefined =
    connectedProvider && connection.method
      ? { providerId: connectedProvider.provider, method: connection.method }
      : undefined;

  if (connectsOnCreate && connection.gatewayProvider) {
    const gatewayModelId = getBuiltinBuildModel(connection.gatewayProvider.provider);
    return {
      connection,
      source,
      catalog,
      modelId: gatewayModelId,
      choice: gatewayModelId
        ? { providerId: connection.gatewayProvider.provider, method: 'api_key', modelId: gatewayModelId }
        : undefined,
      connectsOnCreate,
      pickUnavailable: false,
      pickModel: () => {},
    };
  }

  return {
    connection,
    source,
    connectedProvider,
    catalog,
    modelId,
    choice: selection && modelId ? { ...selection, modelId } : undefined,
    connectsOnCreate,
    lostConnection: lostConnection(restored, connection),
    pickUnavailable: Boolean(pickedId) && !catalog.isPending && !modelId,
    pickModel: id => {
      if (selection) onSave({ ...selection, modelId: id });
    },
  };
}
