import type { MastraGatewayCredits } from '@mastra/client-js';
import { useSessionHost } from '../context/SessionHostContext';
import { ASK_ADMIN_FOR_CREDITS } from '../services/mastra-gateway-credits';

import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

/** Adds Mastra gateway credits, or tells the viewer to ask an admin when they can't. */
export function AddGatewayCreditsAction({ credits }: { credits: MastraGatewayCredits }) {
  if (!credits.canAddCredits) {
    return (
      <Txt variant="body-sm" tone="muted">
        {ASK_ADMIN_FOR_CREDITS}
      </Txt>
    );
  }
  return (
    <Button size="sm" variant="primary" render={<a href={credits.addCreditsUrl} target="_blank" rel="noreferrer" />}>
      Add credits
    </Button>
  );
}

/** The host's credits action, when it can read the gateway's credits. */
export function HostGatewayCreditsAction() {
  return useSessionHost().slots?.gatewayCreditsAction ?? null;
}
