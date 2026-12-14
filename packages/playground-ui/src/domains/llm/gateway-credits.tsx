import type { ReactNode } from 'react';
import { addCreditsTarget } from './add-credits-target';
import {
  ASK_ADMIN_FOR_CREDITS,
  canBuyCredits,
  GATEWAY_CREDITS_RUN_ERROR,
  GatewayCreditsContext,
  useGatewayCredits,
} from './gateway-credits-context';
import type { GatewayCredits } from './gateway-credits-context';
import { Button, buttonVariants } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { Txt } from '@/ds/components/Txt';
import { cn } from '@/utils/cn';

/**
 * Hands the gateway's credits to the chat below, whose run errors offer to add credits. Hosts that can't read them
 * leave `credits` out.
 */
export function GatewayCreditsProvider({ credits, children }: { credits?: GatewayCredits; children: ReactNode }) {
  return <GatewayCreditsContext.Provider value={credits}>{children}</GatewayCreditsContext.Provider>;
}

/** Warns while the gateway has no credits, e.g. under a provider list; nothing otherwise. */
export function GatewayCreditsNotice({ credits }: { credits: GatewayCredits }) {
  if (!credits.outOfCredits) return null;
  const buy = canBuyCredits(credits);
  return (
    <Notice
      variant="warning"
      title="No gateway credits left"
      actionPlacement={buy ? 'end' : 'below'}
      action={buy && <Notice.Button {...addCreditsTarget(credits)}>Add credits</Notice.Button>}
    >
      {credits.canAddCredits === false && ASK_ADMIN_FOR_CREDITS}
    </Notice>
  );
}

/**
 * Beside a run error the gateway's credits caused: "Add credits", or who to ask when the viewer can't. Reads the
 * host's `GatewayCreditsProvider`, and shows nothing until it has credits.
 */
export function AddGatewayCreditsAction() {
  const credits = useGatewayCredits();
  if (!credits) return null;
  if (credits.canAddCredits === false) {
    return (
      <Txt variant="body-sm" tone="muted">
        {ASK_ADMIN_FOR_CREDITS}
      </Txt>
    );
  }
  if (!canBuyCredits(credits)) return null;
  return (
    <Button size="sm" variant="primary" {...addCreditsTarget(credits)}>
      Add credits
    </Button>
  );
}

/** A chat run that failed for lack of gateway credits, with the way to add them. */
export function GatewayCreditsRunError() {
  return (
    <Notice variant="destructive" title={GATEWAY_CREDITS_RUN_ERROR.title} action={<AddGatewayCreditsAction />}>
      <Notice.Message>{GATEWAY_CREDITS_RUN_ERROR.message}</Notice.Message>
    </Notice>
  );
}

/**
 * Reads as a link inside the notice; a native button when the host buys credits in place, like the setup guide's. As
 * tall as the notice's line (`h-4`), so it doesn't push the text below the warning icon.
 */
export function AddGatewayCreditsLink({ credits }: { credits: GatewayCredits }) {
  if (!credits.onAddCredits) {
    return (
      <Button
        variant="link"
        size="sm"
        className="h-4"
        render={<a href={credits.addCreditsUrl} target="_blank" rel="noreferrer" />}
      >
        Add credits
      </Button>
    );
  }
  return (
    <button
      type="button"
      onClick={credits.onAddCredits}
      className={cn(buttonVariants({ variant: 'link', size: 'sm' }), 'h-4')}
    >
      Add credits
    </button>
  );
}
