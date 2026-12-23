import { useState } from 'react';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { usePendingAction } from '@/hooks/use-pending-action';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/utils/toast';

export interface DeletePromptBlockActionProps {
  blockName: string;
  /** Deletes the block. The dialog shows its progress; a rejection keeps it open and says why. On success the page goes back to the list. */
  onDelete: () => Promise<void>;
  disabled?: boolean;
}

export function DeletePromptBlockAction({ blockName, onDelete, disabled = false }: DeletePromptBlockActionProps) {
  const [open, setOpen] = useState(false);
  const { navigate, paths } = useLinkComponent();
  const deletion = usePendingAction(onDelete, {
    onError: error => toast.error(error instanceof Error ? error.message : 'Failed to delete prompt block'),
  });

  const isPending = deletion.isRunning;

  const confirm = async () => {
    if (!(await deletion.run())) return;
    toast.success('Prompt block deleted');
    setOpen(false);
    navigate(paths.promptBlocksLink());
  };

  return (
    <>
      <Button
        icon={<TrashIcon />}
        onClick={() => setOpen(true)}
        disabled={disabled || isPending}
        data-testid="prompt-block-delete"
        variant="ghost"
        size="sm"
      >
        Delete
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialog.Content data-testid="prompt-block-delete-dialog">
          <AlertDialog.Header>
            <AlertDialog.Title>Delete prompt block?</AlertDialog.Title>
            <AlertDialog.Description>
              This permanently deletes &quot;{blockName}&quot;. This cannot be undone.
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel data-testid="prompt-block-delete-cancel" disabled={isPending}>
              Cancel
            </AlertDialog.Cancel>
            <Button
              variant="destructive"
              data-testid="prompt-block-delete-confirm"
              onClick={() => {
                // Use a plain button (not AlertDialog.Close) so the dialog stays
                // open while the request is in flight and on error.
                void confirm();
              }}
              loading={isPending}
            >
              Delete prompt block
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog>
    </>
  );
}
