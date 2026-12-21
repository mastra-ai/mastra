import { useState } from 'react';
import { canSetDisplayConditions } from './can-set-display-conditions';
import { DisplayConditionsDialog } from './display-conditions-dialog';
import type { InlineInstructionBlock, SaveAsPromptBlockFields } from './types';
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
import { usePendingAction } from '@/hooks/use-pending-action';
import type { JsonSchema } from '@/utils/json-schema';
import type { RuleGroup } from '@/utils/rule-engine';

/** The name and description fields. Mounted with each opening, so they start empty every time. */
const SaveAsPromptBlockForm = ({
  onSave,
  error,
}: {
  onSave: (name: string, description: string) => void;
  error?: string;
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

/** The Save as prompt block dialog and its save. Mounted only while saving is allowed, so turning it off drops the dialog. */
const SaveAsPromptBlockAction = ({
  open,
  onOpenChange,
  onSaveAsPromptBlock,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaveAsPromptBlock: (fields: SaveAsPromptBlockFields) => Promise<void>;
}) => {
  const [saveError, setSaveError] = useState<string>();
  const saving = usePendingAction(onSaveAsPromptBlock, {
    onError: error =>
      setSaveError(error instanceof Error && error.message ? error.message : 'Failed to create prompt block'),
  });

  const save = async (name: string, description: string) => {
    setSaveError(undefined);
    if (await saving.run({ name, description: description || undefined })) onOpenChange(false);
  };

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (next) setSaveError(undefined);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange} pending={saving.isRunning}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Save as prompt block</DialogTitle>
          <DialogDescription>Create a reusable prompt block from this content.</DialogDescription>
        </DialogHeader>
        {open && (
          <SaveAsPromptBlockForm onSave={(name, description) => void save(name, description)} error={saveError} />
        )}
      </DialogContent>
    </Dialog>
  );
};

/** A block's actions menu, with the dialogs it opens. */
export const BlockActions = ({
  label,
  block,
  schema,
  onRulesChange,
  onSaveAsPromptBlock,
  onDelete,
}: {
  label: string;
  block: InlineInstructionBlock;
  schema?: JsonSchema;
  onRulesChange: (rules: RuleGroup | undefined) => void;
  /** Saves the block's text and rules as a prompt block; leave it out to not offer it. */
  onSaveAsPromptBlock?: (fields: SaveAsPromptBlockFields) => Promise<void>;
  onDelete?: () => void;
}) => {
  const [openDialog, setOpenDialog] = useState<'conditions' | 'save'>();
  const canSetConditions = canSetDisplayConditions(schema);
  const canSave = Boolean(onSaveAsPromptBlock) && block.content.trim().length > 0;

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
      {onSaveAsPromptBlock && (
        <SaveAsPromptBlockAction
          open={openDialog === 'save'}
          onOpenChange={open => setOpenDialog(open ? 'save' : undefined)}
          onSaveAsPromptBlock={onSaveAsPromptBlock}
        />
      )}
    </>
  );
};
