import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { usePendingAction } from '@/hooks/use-pending-action';

const DELETE_FAILED_MESSAGE = 'Could not delete feedback. Please try again.';

export type FeedbackDeleteDialogProps = {
  /** Deletes the feedback. The dialog closes once it resolves; a rejection keeps it open with the error. */
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
};

/** Confirms a feedback deletion. Mount it while confirming, so each confirmation starts without an error. */
export function FeedbackDeleteDialog({ onConfirm, onClose }: FeedbackDeleteDialogProps) {
  const deletion = usePendingAction(onConfirm);
  const confirm = async () => {
    if (await deletion.run()) onClose();
  };

  return (
    <AlertDialog
      open
      onOpenChange={open => {
        if (!open && !deletion.isRunning) onClose();
      }}
    >
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>Delete feedback?</AlertDialog.Title>
          <AlertDialog.Description>
            This permanently deletes this feedback comment. This action cannot be undone.
          </AlertDialog.Description>
        </AlertDialog.Header>
        {deletion.failed && (
          <Notice variant="destructive" role="alert">
            <Notice.Message>{DELETE_FAILED_MESSAGE}</Notice.Message>
          </Notice>
        )}
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={deletion.isRunning}>Cancel</AlertDialog.Cancel>
          <Button icon={<TrashIcon />} variant="primary" loading={deletion.isRunning} onClick={() => void confirm()}>
            Delete
          </Button>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
}
