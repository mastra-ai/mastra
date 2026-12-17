import { AlertDialog } from '@mastra/playground-ui/components/AlertDialog';
import { Button } from '@mastra/playground-ui/components/Button';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { CHANGE_REQUEST_TERMS } from '@mastra/playground-ui/domains/factory';
import type { ChangeRequestProvider } from '@mastra/playground-ui/domains/factory';
import { IconBranch } from '@mastra/playground-ui/icons/central/IconBranch';
import { toast } from '@mastra/playground-ui/components/Toaster';
import { useEffect, useRef, useState } from 'react';

import { useRebaseSessionChangeRequest } from '../../workspaces/hooks/useSessionChangeRequest';
import type {
  RebaseConfirmation,
  SessionBackgroundRebase,
  SessionChangeRequestState,
} from '../../workspaces/services/user-sessions';
import type { RebaseChangeRequestTarget } from '../../workspaces/hooks/useSessionChangeRequest';

interface RebaseChangeRequestActionProps {
  target: RebaseChangeRequestTarget;
  state: SessionChangeRequestState | undefined;
}

function changeRequestNoun(provider: string): string {
  return CHANGE_REQUEST_TERMS[provider as ChangeRequestProvider]?.singular ?? 'change request';
}

/**
 * Offers a rebase when the code host says the session's change request needs
 * one. The code host rebases the branch; the session's checkout then follows,
 * so the agent's next push is not rejected.
 */
export function RebaseChangeRequestAction({ target, state }: RebaseChangeRequestActionProps) {
  const [confirmation, setConfirmation] = useState<RebaseConfirmation>();
  const changeRequest = state?.changeRequest;
  const noun = changeRequestNoun(changeRequest?.provider ?? '');
  const mutation = useRebaseSessionChangeRequest(target, {
    noun,
    // A checkout that could not follow leaves the dialog open: it says what to do next.
    onSuccess: result => {
      if (result.pending || result.checkoutSynced) setConfirmation(undefined);
    },
  });

  // A rebase the code host was still running when the request was answered settles later, and
  // only the change request read says how. Follow it to its result.
  const background = state?.rebase;
  const [settled, setSettled] =
    useState<Exclude<SessionBackgroundRebase, { status: 'pending' | 'synced' | 'recoverable' }>>();
  const followedId = useRef<string | undefined>(undefined);
  const reportedId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!background) return;
    if (background.status === 'recoverable') {
      if (followedId.current === background.id) {
        followedId.current = undefined;
        toast('Factory stopped waiting for GitLab. Choose Resume checkout sync to check the rebase again.');
      }
      return;
    }
    if (background.status === 'pending') {
      reportedId.current = undefined;
      followedId.current = background.id;
      return;
    }
    if (reportedId.current === background.id) return;
    const followed = followedId.current === background.id;
    // A success someone else already watched finish needs no announcement.
    if (background.status === 'synced' && !followed) return;
    reportedId.current = background.id;
    if (background.status === 'synced') {
      toast(`Rebased the ${noun}. The session is on the rebased branch.`);
      return;
    }
    // What went wrong is shown even to a panel opened after it happened.
    setSettled(background);
  }, [background, noun]);

  const unsynced =
    settled?.status === 'unsynced'
      ? settled
      : mutation.data && !mutation.data.pending && !mutation.data.checkoutSynced
        ? mutation.data
        : undefined;
  const failed = settled?.status === 'failed' ? settled : undefined;

  const resumeAttemptId =
    background?.status === 'recoverable' || background?.status === 'unsynced' ? background.id : undefined;
  const offered =
    state?.canRebase === true &&
    changeRequest &&
    (resumeAttemptId !== undefined ||
      (changeRequest.needsRebase &&
        Boolean(changeRequest.headSha) &&
        changeRequest.state === 'open' &&
        !changeRequest.merged &&
        background?.status !== 'pending'));
  const open = confirmation !== undefined || settled !== undefined;
  const changed =
    confirmation !== undefined &&
    (!offered ||
      confirmation.id !== changeRequest?.id ||
      confirmation.resumeAttemptId !== resumeAttemptId ||
      (!resumeAttemptId && confirmation.headSha !== changeRequest.headSha) ||
      confirmation.baseBranch !== changeRequest.baseBranch);
  const displayed = confirmation ?? changeRequest;
  // Stay mounted while the dialog shows a result, even after the refetch says no rebase is needed.
  if (!offered && !open) return null;

  const setDialogOpen = (next: boolean) => {
    if (mutation.isPending) return;
    if (next) mutation.reset();
    setSettled(undefined);
    setConfirmation(next && changeRequest ? { ...changeRequest, resumeAttemptId } : undefined);
  };

  return (
    <>
      <Button
        size="icon-sm"
        variant="ghost"
        tooltip={resumeAttemptId ? 'Resume checkout sync' : `Rebase ${noun}`}
        onClick={() => setDialogOpen(true)}
      >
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
              <AlertDialog.Title>
                {confirmation?.resumeAttemptId ? 'Resume checkout sync?' : `Rebase ${noun}?`}
              </AlertDialog.Title>
              <AlertDialog.Description>
                {confirmation?.resumeAttemptId
                  ? 'Factory will check the previous GitLab rebase and update this checkout if it finished, without starting another rebase.'
                  : `This rebases the ${noun}'s branch onto ${displayed?.baseBranch ? `the latest ${displayed.baseBranch}` : 'its target branch'} and moves this session onto the rebased branch.`}
              </AlertDialog.Description>
            </AlertDialog.Header>
            <AlertDialog.Body className="flex flex-col gap-2">
              {!confirmation?.resumeAttemptId && (
                <Txt variant="body-sm">
                  The current branch tip is <code>{displayed?.headSha?.slice(0, 8)}</code>. Ask teammates to pause
                  pushes until the rebase finishes. GitLab may also rewrite commits pushed during the rebase.
                </Txt>
              )}
              <Txt variant="body-sm">
                Uncommitted tracked changes or unpushed commits in this session stop the{' '}
                {confirmation?.resumeAttemptId ? 'sync' : 'rebase'}.
              </Txt>
              {mutation.error ? (
                <Txt variant="body-sm" className="text-destructive-foreground" role="alert">
                  {mutation.error.message}
                </Txt>
              ) : changed && !mutation.isPending ? (
                <Txt variant="body-sm" className="text-destructive-foreground" role="alert">
                  This confirmation is out of date. Close the dialog and review the source and target before rebasing.
                </Txt>
              ) : null}
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <AlertDialog.Cancel disabled={mutation.isPending}>Cancel</AlertDialog.Cancel>
              <Button
                size="md"
                disabled={changed || !confirmation}
                onClick={() => {
                  if (confirmation && !changed) mutation.mutate(confirmation);
                }}
                loading={mutation.isPending}
              >
                {confirmation?.resumeAttemptId ? 'Resume checkout sync' : 'Rebase'}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Content>
        )}
      </AlertDialog>
    </>
  );
}
