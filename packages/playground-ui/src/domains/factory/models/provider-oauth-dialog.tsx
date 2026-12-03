import { FactoryRequestError } from '@mastra/client-js';
import { useEffect, useEffectEvent, useState } from 'react';
import { providerDisplayName } from './model-picker-catalog';
import { Button } from '@/ds/components/Button';
import { CopyButton } from '@/ds/components/CopyButton';
import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Input } from '@/ds/components/Input';
import { toast } from '@/ds/components/Toaster';
import { Txt } from '@/ds/components/Txt';
import { IconLoadingCircle } from '@/ds/icons/central/IconLoadingCircle';
import { IconSquareArrowTopRight } from '@/ds/icons/central/IconSquareArrowTopRight';

export interface OAuthStartResponse {
  sessionId: string;
  kind: 'paste-code' | 'device-code';
  url: string;
  userCode?: string;
  instructions: string;
  expiresAt: number;
  nextPollMs?: number;
}

/** `alreadySignedIn`: the subscription was already held, so its account took the sign-in and nothing was added. */
export interface OAuthCompleteResponse {
  status: 'complete';
  alreadySignedIn?: { label?: string };
}

export type OAuthPollResponse =
  | { status: 'pending'; nextPollMs: number }
  | OAuthCompleteResponse
  | { status: 'failed'; error: string };

/** Completes a sign-in: `complete` sends a pasted code, `poll` checks a device-code sign-in. */
export interface ProviderOAuthActions {
  /** Resolves anything; a host that sends the server's `OAuthCompleteResponse` gets the already-signed-in notice. */
  complete: (args: { provider: string; sessionId: string; code: string }) => Promise<unknown>;
  poll: (args: { provider: string; sessionId: string }) => Promise<OAuthPollResponse>;
}

export interface ProviderOAuthDialogProps {
  provider: string;
  session: OAuthStartResponse;
  actions: ProviderOAuthActions;
  scopeNotice?: string;
  onClose: () => void;
  onComplete: () => void;
}

export function ProviderOAuthDialog(props: ProviderOAuthDialogProps) {
  if (props.session.kind === 'paste-code') {
    return <PasteCodeDialog {...props} />;
  }

  return <DeviceCodeDialog {...props} />;
}

function openAuthorizationUrl(url: string) {
  window.open(url, '_blank', 'noopener,noreferrer');
}

const focusOnAttach = (node: HTMLElement | null) => node?.focus();

/** A sign-in that added nothing would otherwise look like one that added an account. */
function reportAlreadySignedIn(response: unknown) {
  if (typeof response !== 'object' || response === null || !('alreadySignedIn' in response)) return;
  const held = response.alreadySignedIn;
  if (typeof held !== 'object' || held === null) return;
  const account = 'label' in held && typeof held.label === 'string' ? held.label : 'This account';
  toast.info(`${account} is already signed in. Its sign-in was renewed, and no account was added.`);
}

function PasteCodeDialog({ provider, session, actions, onClose, onComplete, scopeNotice }: ProviderOAuthDialogProps) {
  const displayName = providerDisplayName(provider);
  const [completing, setCompleting] = useState(false);
  const [failure, setFailure] = useState<unknown>();
  const [code, setCode] = useState('');
  // The server drops a sign-in it refuses for want of room: another attempt would only find it gone.
  const ended = failure instanceof FactoryRequestError && failure.code === 'account_limit_reached';

  const complete = async () => {
    const authorizationCode = code.trim();
    if (!authorizationCode || completing) return;
    setFailure(undefined);
    setCompleting(true);
    try {
      reportAlreadySignedIn(await actions.complete({ provider, sessionId: session.sessionId, code: authorizationCode }));
      onComplete();
    } catch (error) {
      setFailure(error);
    } finally {
      setCompleting(false);
    }
  };

  const close = () => {
    if (!completing) onClose();
  };

  return (
    <Dialog open onOpenChange={open => !open && close()} pending={completing}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Sign in to {displayName}</DialogTitle>
          <DialogDescription>{scopeNotice ?? 'Authorize your account and paste the returned code.'}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Txt as="p" variant="caption" tone="muted">
            {session.instructions}
          </Txt>
          <Button icon={<IconSquareArrowTopRight />} disabled={ended} onClick={() => openAuthorizationUrl(session.url)}>
            Open authorization page
          </Button>
          <Input
            autoFocus
            aria-label="Authorization code"
            placeholder="Paste authorization code"
            value={code}
            disabled={completing || ended}
            onChange={event => setCode(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') void complete();
            }}
          />
          {failure instanceof Error && (
            <Txt as="p" variant="caption" className="text-destructive-foreground" role="alert">
              {failure.message}
            </Txt>
          )}
        </DialogBody>
        <DialogFooter>
          {/* An ended sign-in leaves this one control, which takes the focus. */}
          <DialogCancel ref={ended ? focusOnAttach : undefined}>Cancel</DialogCancel>
          {!ended && (
            <DialogAction
              disabled={!code.trim()}
              onConfirm={() => void complete()}
              loading={completing}
            >
              Complete sign in
            </DialogAction>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeviceCodeDialog({ provider, session, actions, onClose, onComplete, scopeNotice }: ProviderOAuthDialogProps) {
  const displayName = providerDisplayName(provider);
  const [polling, setPolling] = useState(false);
  const [nextPollAt, setNextPollAt] = useState(() => Date.now() + (session.nextPollMs ?? 1000));
  const [flowError, setFlowError] = useState<string>();

  // One check per scheduled time; the answer schedules the next one, ends the sign-in, or reports why it failed.
  const poll = useEffectEvent(async () => {
    setPolling(true);
    try {
      const response = await actions.poll({ provider, sessionId: session.sessionId });
      if (response.status === 'complete') {
        reportAlreadySignedIn(response);
        onComplete();
        return;
      }
      if (response.status === 'failed') {
        setFlowError(response.error);
        return;
      }
      setNextPollAt(Date.now() + response.nextPollMs);
    } catch (error) {
      setFlowError(error instanceof Error ? error.message : String(error));
    } finally {
      setPolling(false);
    }
  });

  useEffect(() => {
    const timer = window.setTimeout(() => void poll(), Math.max(0, nextPollAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [nextPollAt]);

  const close = () => {
    if (!polling) onClose();
  };

  return (
    <Dialog open onOpenChange={open => !open && close()}>
      <DialogContent>
        <DialogHeader className="items-center text-center">
          <DialogTitle>Sign in to {displayName}</DialogTitle>
          <DialogDescription>
            {scopeNotice ?? 'Enter the device code on the provider authorization page.'}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="items-center text-center">
          {session.userCode && (
            <div className="flex w-full min-w-0 items-center justify-center gap-2">
              <Txt
                as="span"
                variant="title"
                font="mono"
                className="min-w-0 flex-1 tracking-widest break-all select-all"
              >
                {session.userCode}
              </Txt>
              <CopyButton content={session.userCode} variant="ghost" size="icon-sm" tooltip="Copy code" />
            </div>
          )}
          <Button
            icon={<IconSquareArrowTopRight />}
            className="w-full"
            onClick={() => openAuthorizationUrl(session.url)}
          >
            Open authorization page
          </Button>
        </DialogBody>
        <DialogFooter>
          {flowError ? (
            <Txt
              as="p"
              variant="caption"
              className="mr-auto min-w-0 break-words text-destructive-foreground"
              role="alert"
            >
              {flowError}
            </Txt>
          ) : (
            <div className="mr-auto flex items-center gap-2 text-muted-foreground" role="status">
              <IconLoadingCircle className="size-icon-sm motion-safe:animate-spin motion-reduce:animate-none" />
              <Txt as="span" variant="caption">
                Waiting for authorization…
              </Txt>
            </div>
          )}
          <DialogCancel disabled={polling}>Cancel</DialogCancel>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
