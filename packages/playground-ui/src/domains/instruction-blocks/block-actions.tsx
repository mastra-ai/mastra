import { useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';
import { useState } from 'react';
import { canSetDisplayConditions } from './can-set-display-conditions';
import { DisplayConditionsDialog } from './display-conditions-dialog';
import type { InlineInstructionBlock } from './types';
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
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Field, FieldLabel } from '@/ds/components/Field';
import { Form } from '@/ds/components/Form';
import { Input } from '@/ds/components/Input';
import { Notice } from '@/ds/components/Notice';
import { IconBookmarkPlus } from '@/ds/icons/central/IconBookmarkPlus';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconRuler } from '@/ds/icons/central/IconRuler';
import type { JsonSchema } from '@/utils/json-schema';
import type { RuleGroup } from '@/utils/rule-engine';

/** The name and description fields. Mounted with each opening, so they start empty every time. */
const SaveAsPromptBlockForm = ({
  onSave,
  error,
}: {
  onSave: (name: string, description: string) => void;
  error: string | null;
}) => {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');

  return (
    <Form
      onSubmit={e => {
        e.preventDefault();
        if (!name.trim()) return;
        onSave(name.trim(), description.trim());
      }}
    >
      <DialogBody>
        <Field>
          <FieldLabel>Name</FieldLabel>
          <Input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Tone guidelines" autoFocus />
        </Field>
        <Field>
          <FieldLabel>Description (optional)</FieldLabel>
          <Input value={description} onChange={e => setDescription(e.target.value)} placeholder="Brief description" />
        </Field>
        {error ? (
          <div role="alert">
            <Notice variant="destructive">{error}</Notice>
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
        <DialogAction type="submit" disabled={!name.trim()}>
          Save
        </DialogAction>
      </DialogFooter>
    </Form>
  );
};

const SaveAsPromptBlockDialog = ({
  open,
  onOpenChange,
  onSave,
  isPending,
  error,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (name: string, description: string) => void;
  isPending: boolean;
  error: string | null;
}) => (
  <Dialog open={open} onOpenChange={onOpenChange} pending={isPending}>
    <DialogContent size="sm">
      <DialogHeader>
        <DialogTitle>Save as prompt block</DialogTitle>
        <DialogDescription>Create a reusable prompt block from this content.</DialogDescription>
      </DialogHeader>
      {open && <SaveAsPromptBlockForm onSave={onSave} error={error} />}
    </DialogContent>
  </Dialog>
);

/** The Save as prompt block dialog and its save. Mounted only while saving is allowed, so turning it off drops the dialog. */
const SaveAsPromptBlockAction = ({
  block,
  open,
  onOpenChange,
  onConvertToRef,
}: {
  block: InlineInstructionBlock;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConvertToRef: (blockId: string) => void;
}) => {
  const [saveError, setSaveError] = useState<string | null>(null);
  const { createStoredPromptBlock } = useStoredPromptBlockMutations();

  const save = (name: string, description: string) => {
    setSaveError(null);
    createStoredPromptBlock.mutate(
      { name, description: description || undefined, content: block.content, rules: block.rules },
      {
        onSuccess: data => {
          onOpenChange(false);
          onConvertToRef(data.id);
        },
        onError: (err: Error) => setSaveError(err.message || 'Failed to create prompt block'),
      },
    );
  };

  return (
    <SaveAsPromptBlockDialog
      open={open}
      onOpenChange={next => {
        onOpenChange(next);
        if (next) setSaveError(null);
      }}
      onSave={save}
      isPending={createStoredPromptBlock.isPending}
      error={saveError}
    />
  );
};

/** A block's actions menu, with the dialogs it opens. */
export const BlockActions = ({
  label,
  block,
  schema,
  onRulesChange,
  onConvertToRef,
  onDelete,
}: {
  label: string;
  block: InlineInstructionBlock;
  schema?: JsonSchema;
  onRulesChange: (rules: RuleGroup | undefined) => void;
  onConvertToRef?: (promptBlockId: string) => void;
  onDelete?: () => void;
}) => {
  const [openDialog, setOpenDialog] = useState<'conditions' | 'save'>();
  const canSetConditions = canSetDisplayConditions(schema);
  const canSave = Boolean(onConvertToRef) && block.content.trim().length > 0;

  return (
    <>
      {(canSetConditions || canSave || onDelete) && (
        <DropdownMenu>
          <DropdownMenu.Trigger variant="ghost" size="icon-sm" aria-label={`Actions for ${label}`}>
            <IconDotGrid1x3Horizontal />
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end">
            {canSetConditions && (
              <DropdownMenu.Item onSelect={() => setOpenDialog('conditions')}>
                <IconRuler />
                Display conditions
              </DropdownMenu.Item>
            )}
            {canSave && (
              <DropdownMenu.Item onSelect={() => setOpenDialog('save')}>
                <IconBookmarkPlus />
                Save as prompt block
              </DropdownMenu.Item>
            )}
            {onDelete && (
              <DropdownMenu.Item variant="destructive" onSelect={onDelete}>
                <IconCrossMedium />
                Delete block
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu>
      )}
      <DisplayConditionsDialog
        entityName={label}
        schema={schema}
        rules={block.rules}
        onRulesChange={onRulesChange}
        open={openDialog === 'conditions'}
        onOpenChange={open => setOpenDialog(open ? 'conditions' : undefined)}
      />
      {onConvertToRef && (
        <SaveAsPromptBlockAction
          block={block}
          open={openDialog === 'save'}
          onOpenChange={open => setOpenDialog(open ? 'save' : undefined)}
          onConvertToRef={onConvertToRef}
        />
      )}
    </>
  );
};
