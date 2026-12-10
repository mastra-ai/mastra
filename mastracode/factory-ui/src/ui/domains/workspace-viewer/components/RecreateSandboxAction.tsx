import { AlertDialog } from '@mastra/playground-ui/components/AlertDialog';
import { Button } from '@mastra/playground-ui/components/Button';
import { Checkbox } from '@mastra/playground-ui/components/Checkbox';
import { Field, FieldLabel } from '@mastra/playground-ui/components/Field';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { useState } from 'react';

import type { WorkspaceChanges } from '@internal/factory-contract';
import { useRecreateSessionSandbox } from '../../workspaces/hooks/useRecreateSessionSandbox';
import type { RecreateSandboxTarget } from '../../workspaces/hooks/useRecreateSessionSandbox';
import { IconArrowRotateCounterClockwise } from '@mastra/playground-ui/icons/central/IconArrowRotateCounterClockwise';

interface RecreateSandboxActionProps {
  target: RecreateSandboxTarget;
  /** The sandbox can reboot in place. Without it the dialog only recreates. */
  canRestart: boolean;
  changes?: WorkspaceChanges;
  changesLoading: boolean;
  changesError?: Error;
}

function changesWarning({
  changes,
  changesLoading,
  changesError,
}: Pick<RecreateSandboxActionProps, 'changes' | 'changesLoading' | 'changesError'>) {
  if (changesLoading) return 'Checking for uncommitted changes…';
  // A stuck sandbox often can't report its changes, so assume they exist.
  if (changesError || !changes?.available) return "Uncommitted changes couldn't be checked and will be lost.";
  const count = changes.changes.length;
  if (count === 0) return undefined;
  return `${count} uncommitted ${count === 1 ? 'change' : 'changes'} will be lost.`;
}

export function RecreateSandboxAction({ target, canRestart, ...changesState }: RecreateSandboxActionProps) {
  const [open, setOpen] = useState(false);
  const [recreateChecked, setRecreateChecked] = useState(false);
  const recreate = !canRestart || recreateChecked;
  const mutation = useRecreateSessionSandbox(target, { onSuccess: () => setOpen(false) });
  const warning = changesWarning(changesState);
  const verb = canRestart ? 'Restart' : 'Recreate';

  const setDialogOpen = (next: boolean) => {
    if (mutation.isPending) return;
    if (next) {
      mutation.reset();
      setRecreateChecked(false);
    }
    setOpen(next);
  };

  return (
    <>
      <Button size="icon-sm" variant="ghost" tooltip={`${verb} sandbox`} onClick={() => setDialogOpen(true)}>
        <IconArrowRotateCounterClockwise />
      </Button>
      <AlertDialog open={open} onOpenChange={setDialogOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{verb} sandbox?</AlertDialog.Title>
            <AlertDialog.Description>
              {canRestart
                ? 'This reboots the sandbox. Files are kept, including uncommitted changes. Running processes, like dev servers, stop.'
                : 'This deletes the sandbox and every file in it. The next message starts a fresh one from the template.'}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Body className="flex flex-col gap-2">
            {canRestart ? (
              <Field orientation="horizontal">
                <Checkbox
                  checked={recreateChecked}
                  disabled={mutation.isPending}
                  onCheckedChange={value => setRecreateChecked(value === true)}
                />
                <FieldLabel size="smaller">Destroy and recreate it instead</FieldLabel>
              </Field>
            ) : null}
            {recreate ? (
              <div className="flex flex-col gap-1">
                {canRestart ? (
                  <Txt variant="body-sm">
                    This deletes the sandbox and every file in it. The next message starts a fresh one from the
                    template.
                  </Txt>
                ) : null}
                {warning ? <Txt variant="body-sm">{warning}</Txt> : null}
              </div>
            ) : null}
            <Txt variant="body-sm">A running agent will be stopped.</Txt>
            {mutation.error ? (
              <Txt variant="body-sm" className="text-destructive-foreground" role="alert">
                {mutation.error.message}
              </Txt>
            ) : null}
          </AlertDialog.Body>
          <AlertDialog.Footer>
            <AlertDialog.Cancel disabled={mutation.isPending}>Cancel</AlertDialog.Cancel>
            <Button
              variant={recreate ? 'destructive' : 'default'}
              size="md"
              onClick={() => mutation.mutate({ recreate })}
              loading={mutation.isPending}
            >
              {recreate ? 'Recreate' : 'Restart'}
            </Button>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog>
    </>
  );
}
