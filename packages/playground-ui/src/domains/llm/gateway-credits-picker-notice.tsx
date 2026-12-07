import { ASK_ADMIN_FOR_CREDITS, canBuyCredits } from './gateway-credits-context';
import type { GatewayCredits } from './gateway-credits-context';
import type { ModelPickerNotice } from './model-picker-types';
import { Button } from '@/ds/components/Button';

/** The picker's notice on the Mastra Gateway while it has no credits; undefined otherwise. */
export function gatewayCreditsPickerNotice(credits: GatewayCredits | undefined): ModelPickerNotice | undefined {
  if (!credits?.outOfCredits) return undefined;
  return {
    message: 'No Gateway credits left',
    action: canBuyCredits(credits) ? (
      <Button variant="link" size="sm" render={<a href={credits.addCreditsUrl} target="_blank" rel="noreferrer" />}>
        Add credits
      </Button>
    ) : credits.canAddCredits === false ? (
      ASK_ADMIN_FOR_CREDITS
    ) : undefined,
  };
}
