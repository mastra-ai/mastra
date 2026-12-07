import { AddGatewayCreditsLink } from './gateway-credits';
import { ASK_ADMIN_FOR_CREDITS, canBuyCredits } from './gateway-credits-context';
import type { GatewayCredits } from './gateway-credits-context';
import type { ModelPickerNotice } from './model-picker-types';

/** The picker's notice on the Mastra Gateway while it has no credits; undefined otherwise. */
export function gatewayCreditsPickerNotice(credits: GatewayCredits | undefined): ModelPickerNotice | undefined {
  if (!credits?.outOfCredits) return undefined;
  return { message: 'No Gateway credits left', action: pickerAction(credits) };
}

/** "Add credits" for whoever can buy them, who to ask for whoever can't, nothing when there's nowhere to link. */
function pickerAction(credits: GatewayCredits): ModelPickerNotice['action'] {
  if (!canBuyCredits(credits)) return credits.canAddCredits === false ? ASK_ADMIN_FOR_CREDITS : undefined;
  return <AddGatewayCreditsLink credits={credits} />;
}
