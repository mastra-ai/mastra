import { AddGatewayCreditsLink } from './gateway-credits';
import { ASK_ADMIN_FOR_CREDITS, canBuyCredits } from './gateway-credits-context';
import type { GatewayCredits } from './gateway-credits-context';
import type { ModelPickerNotice, ModelPickerProvider } from './model-picker-types';

/** The picker's notice on the Mastra Gateway while it has no credits; undefined otherwise. */
export function gatewayCreditsPickerNotice(credits: GatewayCredits | undefined): ModelPickerNotice | undefined {
  if (!credits?.outOfCredits) return undefined;
  return { message: 'No Gateway credits left', action: pickerAction(credits) };
}

/** The picker's providers with the out-of-credits notice on the Mastra Gateway (`mastra`), for hosts that list it. */
export function withGatewayCreditsNotice(
  providers: ModelPickerProvider[],
  credits: GatewayCredits | undefined,
): ModelPickerProvider[] {
  const notice = gatewayCreditsPickerNotice(credits);
  if (!notice) return providers;
  return providers.map(provider => (provider.id === 'mastra' ? { ...provider, notice } : provider));
}

/** "Add credits" for whoever can buy them, who to ask for whoever can't, nothing when there's nowhere to link. */
function pickerAction(credits: GatewayCredits): ModelPickerNotice['action'] {
  if (!canBuyCredits(credits)) return credits.canAddCredits === false ? ASK_ADMIN_FOR_CREDITS : undefined;
  return <AddGatewayCreditsLink credits={credits} />;
}
