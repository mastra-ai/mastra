import { AlertDialog } from '@mastra/playground-ui/components/AlertDialog';
import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { CHANGE_REQUEST_TERMS } from '@mastra/playground-ui/domains/factory';
import type { ChangeRequestProvider } from '@mastra/playground-ui/domains/factory';
import { IconBranch } from '@mastra/playground-ui/icons/central/IconBranch';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { useEffect, useRef, useState } from 'react';

import {
  useRebaseSessionChangeRequest,
  useRefreshSessionCheckout,
  useSessionChangeRequest,
} from '../../workspaces/hooks/useSessionChangeRequest';
import type { SessionBackgroundRebase } from '../../workspaces/services/user-sessions';
import type { RebaseChangeRequestTarget } from '../../workspaces/hooks/useSessionChangeRequest';

interface RebaseChangeRequestActionProps {
  target: RebaseChangeRequestTarget;
  /** The session's base branch, named in the confirmation. */
  baseBranch?: string;
}

function changeRequestNoun(provider: string): string {
  return CHANGE_REQUEST_TERMS[provider as ChangeRequestProvider]?.singular ?? 'change request';
}

/**
 * Offers a rebase when the code host says the session's change request needs
 * one. The code host rebases the branch; the session's checkout then follows,
 * so the agent's next push is not rejected.
 */
export function RebaseChangeRequestAction({ target, baseBranch }: RebaseChangeRequestActionProps) {
  const [open, setOpen] = useState(false);
  const state = useSessionChangeRequest(target.sessionId, { enabled: true });
  const changeRequest = state.data?.changeRequest;
  const noun = changeRequestNoun(changeRequest?.provider ?? '');
  const mutation = useRebaseSessionChangeRequest(target, {
    noun,
    // A checkout that could not follow leaves the dialog open: it says what to do next.
    onSuccess: result => {
      if (result.pending || result.checkoutSynced) setOpen(false);
    },
  });
  const refreshCheckout = useRefreshSessionCheckout(target);

  // A rebase the code host was still running when the request was answered settles later, and
  // only the change request read says how. Follow it to its result.
  const background = state.data?.rebase;
  const [settled, setSettled] = useState<Exclude<SessionBackgroundRebase, { status: 'pending' | 'synced' }>>();
  const followedId = useRef<string | undefined>(undefined);
  const reportedId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!background) return;
    if (background.status === 'pending') {
      followedId.current = background.id;
      return;
    }
    if (reportedId.current === background.id) return;
    const followed = followedId.current === background.id;
    // A success someone else already watched finish needs no announcement.
    if (background.status === 'synced' && !followed) return;
    reportedId.current = background.id;
    // The read that brought the result came before or as the checkout moved.
    if (followed && background.status !== 'failed') refreshCheckout();
    if (background.status === 'synced') {
      toast(`Rebased the ${noun}. The session is on the rebased branch.`);
      return;
    }
    // What went wrong is shown even to a panel opened after it happened.
    setSettled(background);
    setOpen(true);
  }, [background, noun, refreshCheckout]);

  const unsynced =
    settled?.status === 'unsynced'
      ? settled
      : mutation.data && !mutation.data.pending && !mutation.data.checkoutSynced
        ? mutation.data
        : undefined;
  const failed = settled?.status === 'failed' ? settled : undefined;

  const offered =
    state.data?.canRebase === true &&
    changeRequest?.needsRebase === true &&
    changeRequest.state === 'open' &&
    !changeRequest.merged &&
    // Already rebasing: the result arrives through the change request.
    background?.status !== 'pending';
  // Stay mounted while the dialog shows a result, even after the refetch says no rebase is needed.
  if (!offered && !open) return null;

  const setDialogOpen = (next: boolean) => {
    if (mutation.isPending) return;
    if (next) mutation.reset();
    setSettled(undefined);
    setOpen(next);
  };

  return (
    <>
      <Button size="icon-sm" variant="ghost" tooltip={`Rebase ${noun}`} onClick={() => setDialogOpen(true)}>
        <IconBranch />
      </Button>
      <AlertDialog open={open} onOpenChange={setDialogOpen}>
        {failed ? (
          <AlertDialog.Content>
            <AlertDialog.Header>
              <AlertDialog.Title>Could not rebase the {noun}</AlertDialog.Title>
              <AlertDialog.Description>
                The code host did not finish the rebase. The session's checkout was left as it was.
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Body className="flex flex-col gap-2">
              <Txt variant="body-sm" className="text-destructive-foreground" role="alert">
                {failed.error}
              </Txt>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <AlertDialog.Cancel>Close</AlertDialog.Cancel>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        ) : unsynced ? (
          <AlertDialog.Content>
            <AlertDialog.Header>
              <AlertDialog.Title>Rebased the {noun}, but this session did not follow</AlertDialog.Title>
              <AlertDialog.Description>
                The branch is rebased on the code host. The session's checkout is still on the old commits, so the
                agent's next push is rejected until the checkout is on the rebased branch.
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Body className="flex flex-col gap-2">
              <Txt variant="body-sm" className="text-destructive-foreground" role="alert">
                {unsynced.error ?? 'The checkout could not be updated.'}
              </Txt>
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <AlertDialog.Cancel>Close</AlertDialog.Cancel>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        ) : (
          <AlertDialog.Content>
            <AlertDialog.Header>
              <AlertDialog.Title>Rebase {noun}?</AlertDialog.Title>
              <AlertDialog.Description>
                {`This rebases the ${noun}'s branch onto ${baseBranch ? `the latest ${baseBranch}` : 'its target branch'} and moves this session onto the rebased branch.`}
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Body className="flex flex-col gap-2">
              <Txt variant="body-sm">
                The branch's commits are rewritten. Work in the session that was never pushed stops the rebase before
                anything changes.
              </Txt>
              {mutation.error ? (
                <Txt variant="body-sm" className="text-destructive-foreground" role="alert">
                  {mutation.error.message}
                </Txt>
              ) : null}
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <AlertDialog.Cancel disabled={mutation.isPending}>Cancel</AlertDialog.Cancel>
              <Button size="md" onClick={() => mutation.mutate()} loading={mutation.isPending}>
                Rebase
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        )}
      </AlertDialog>
    </>
  );
}
