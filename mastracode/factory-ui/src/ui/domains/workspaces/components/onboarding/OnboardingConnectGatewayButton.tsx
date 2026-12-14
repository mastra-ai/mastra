import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { formatModelName } from '@mastra/playground-ui/utils/model';
import { useId } from 'react';

import type { ProviderInfo } from '../../../../../api/types';
import type { OnboardingModelLane } from '../../hooks/useOnboardingModelLane';
import type { PreviewProvider } from '../../hooks/useProviderConnection';

/**
 * Creates the lane's gateway key, or picks the one the account already has, and starts the lane on the
 * gateway's default model. Previews the gateway while pointed at. When Create can connect the gateway
 * itself, the button is only a way to connect early (and pick another gateway model), so it steps back.
 */
export function OnboardingConnectGatewayButton({
  lane,
  gateway,
  onPreviewProvider,
}: {
  lane: OnboardingModelLane;
  gateway: ProviderInfo;
  onPreviewProvider: PreviewProvider;
}) {
  const { connection } = lane;
  const preview = () => onPreviewProvider(gateway.provider, 'api_key');
  const restore = () => onPreviewProvider(undefined);
  const verb = connection.isConfigured(gateway, 'api_key') ? 'Use' : 'Connect';
  const allowed = connection.canConfigure(gateway, 'api_key');
  const reasonId = useId();
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant={lane.connectsOnCreate ? 'default' : 'primary'}
        disabled={connection.pending || !allowed}
        aria-describedby={allowed ? undefined : reasonId}
        onMouseEnter={preview}
        onMouseLeave={restore}
        onFocus={preview}
        onBlur={restore}
        onClick={() => {
          connection.chooseGateway();
          preview();
        }}
        loading={connection.connectingGateway}
      >
        {`${verb} Mastra Gateway`}
      </Button>
      {lane.connectsOnCreate && lane.modelId && (
        <Txt variant="meta" tone="muted">
          {`Or just create your factory: Mastra Gateway connects then, starting on ${formatModelName(lane.modelId)} if it offers it, or else its first available model.`}
        </Txt>
      )}
      {!allowed && (
        <Txt id={reasonId} variant="meta" tone="muted">
          Only an organization admin can connect Mastra Gateway for the company account. Choose Your own provider to use
          one that is already connected.
        </Txt>
      )}
    </div>
  );
}
