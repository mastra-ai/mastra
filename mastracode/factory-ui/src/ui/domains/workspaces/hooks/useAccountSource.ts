import { useEffect, useState } from 'react';

import type { ProviderInfo } from '../../../../api/types';
import type { ProviderConnection } from './useProviderConnection';

export type AccountSource = 'gateway' | 'own';

export interface AccountSourceChoice {
  source: AccountSource;
  /** Gateway connects (or waits for its primary action); own drops the gateway and leaves the pick to the list. */
  choose: (next: AccountSource) => void;
}

/** The source the lane's selected provider belongs to; undefined while nothing is selected. */
function sourceOf(provider?: ProviderInfo, gateway?: ProviderInfo): AccountSource | undefined {
  if (!provider || !gateway) return undefined;
  return provider.provider === gateway.provider ? 'gateway' : 'own';
}

/**
 * Whether a lane that offers the Mastra Gateway is on it. The selected provider decides, so the tab never
 * disagrees with what Create submits; with nothing selected, the user's pick, else the recommended gateway
 * unless this user can't connect it (a member on the company account), which opens on their own provider.
 *
 * A gateway that is already connected for the lane's account is selected without a click, until the user
 * picks their own provider: that choice stands for as long as the lane does.
 */
export function useAccountSource(
  connection: ProviderConnection,
  { offersGateway = true }: { offersGateway?: boolean } = {},
): AccountSourceChoice {
  const [picked, setPicked] = useState<AccountSource>();
  const gateway = offersGateway ? connection.gatewayProvider : undefined;
  const gatewayAllowed = !gateway || connection.canConfigure(gateway, 'api_key');
  const autoSelect =
    gateway !== undefined &&
    picked !== 'own' &&
    !connection.isPending &&
    !connection.catalogError &&
    !connection.pending &&
    !connection.selectedProviderId &&
    connection.isConfigured(gateway, 'api_key');
  const { chooseGateway } = connection;
  useEffect(() => {
    // Configured, so this selects at once: it never connects a key on its own.
    if (autoSelect) chooseGateway();
  }, [autoSelect, chooseGateway]);
  return {
    source: sourceOf(connection.provider, gateway) ?? picked ?? (gatewayAllowed ? 'gateway' : 'own'),
    choose: next => {
      setPicked(next);
      // A failure from the other source's attempt no longer applies.
      connection.clearError();
      if (next === 'own') {
        if (gateway && connection.provider === gateway) connection.clear();
        return;
      }
      if (gateway && connection.isConfigured(gateway, 'api_key')) connection.chooseGateway();
      else connection.clear();
    },
  };
}
