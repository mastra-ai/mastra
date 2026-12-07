import { createContext, useContext } from 'react';

/**
 * The Mastra Gateway's credits, as the host's server read them from the gateway. The gateway decides
 * `outOfCredits`, so no app repeats the balance check.
 */
export interface GatewayCredits {
  /**
   * Gateway requests fail until credits are added: nothing left, no unlimited plan, and no provider keys of the
   * organization's own (BYOK) to route through.
   */
  outOfCredits: boolean;
  /** Dollars left (1 credit = $1); absent when unknown. */
  remaining?: number;
  unlimited?: boolean;
  /** Where the organization buys credits. Without it the notices say what's wrong but link nowhere. */
  addCreditsUrl?: string;
  /** Only organization admins can buy credits. Absent when the host can't tell, which offers the link. */
  canAddCredits?: boolean;
}

export const ASK_ADMIN_FOR_CREDITS = 'Ask an admin of your Mastra organization to add credits.';

/** The run failed because the gateway has no credits left. */
export const GATEWAY_CREDITS_RUN_ERROR = {
  title: 'Out of Mastra Gateway credits',
  message: 'Your organization has no gateway credits left. Add credits, or choose another model.',
};

/** `MessageMetadata.errorKind` of a chat run the Mastra Gateway refused for lack of credits. */
export const GATEWAY_CREDITS_ERROR = 'gateway_credits';

export const GatewayCreditsContext = createContext<GatewayCredits | undefined>(undefined);

/** The credits the host's `GatewayCreditsProvider` holds, or undefined until it has read them. */
export function useGatewayCredits(): GatewayCredits | undefined {
  return useContext(GatewayCreditsContext);
}

/** Whether the viewer can follow a link to buy credits. */
export const canBuyCredits = (credits: GatewayCredits) =>
  credits.canAddCredits !== false && Boolean(credits.addCreditsUrl);
