import type { CreateStoredPromptBlockParams } from '@mastra/client-js';
import { useState } from 'react';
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
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { Notice } from '@/ds/components/Notice';
import { Textarea } from '@/ds/components/Textarea';
import { usePendingAction } from '@/hooks/use-pending-action';

export interface PromptBlockPickerCreateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Creates the shared block and resolves with it. */
  onCreate: (params: CreateStoredPromptBlockParams) => Promise<{ id: string }>;
  /** Takes the new block's id, e.g. to reference it. */
  onCreated: (promptBlockId: string) => void;
}

/** Creates a shared block from scratch. Its fields start empty with each opening. */
export function PromptBlockPickerCreateDialog({
  open,
  onOpenChange,
  onCreate,
  onCreated,
}: PromptBlockPickerCreateDialogProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [content, setContent] = useState('');
  const [error, setError] = useState<string>();
  const creating = usePendingAction(
    async () => {
      const created = await onCreate({
        name: name.trim(),
        description: description.trim() || undefined,
        content,
      });
      onCreated(created.id);
    },
    {
      onError: failure =>
        setError(failure instanceof Error && failure.message ? failure.message : 'Failed to create shared block'),
    },
  );
  const canCreate = Boolean(name.trim() && content.trim());

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={creating.isRunning}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New shared block</DialogTitle>
          <DialogDescription>Write instructions once and add them to any agent.</DialogDescription>
        </DialogHeader>
        <Form
          onSubmit={event => {
            event.preventDefault();
            if (!canCreate) return;
            setError(undefined);
            void creating.run().then(created => created && onOpenChange(false));
          }}
        >
          <DialogBody>
            <Field>
              <FieldLabel>Name</FieldLabel>
              <Input
                value={name}
                onChange={event => setName(event.target.value)}
                placeholder="e.g. Tone guidelines"
                autoFocus
              />
            </Field>
            <Field>
              <FieldLabel>Description (optional)</FieldLabel>
              <Input value={description} onChange={event => setDescription(event.target.value)} />
            </Field>
            <Field>
              <FieldLabel>Instructions</FieldLabel>
              <Textarea
                value={content}
                onChange={event => setContent(event.target.value)}
                placeholder="Use {{name}} for a variable."
                rows={6}
              />
            </Field>
            {error ? (
              <div role="alert">
                <Notice variant="destructive">{error}</Notice>
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <DialogCancel>Cancel</DialogCancel>
            <DialogAction type="submit" disabled={!canCreate}>
              Create
            </DialogAction>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
