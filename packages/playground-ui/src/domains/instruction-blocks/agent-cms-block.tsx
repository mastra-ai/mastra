import type { DraggableProvidedDragHandleProps } from '@hello-pangea/dnd';
import { useStoredPromptBlockMutations } from '@mastra/react/hooks/prompt-blocks';
import { useCallback, useEffect, useState } from 'react';
import { AgentCMSRefBlock } from './agent-cms-ref-block';
import { canSetDisplayConditions } from './can-set-display-conditions';
import { DisplayConditionsDialog } from './display-conditions-dialog';
import type { InstructionBlock, InlineInstructionBlock } from './types';
import { ContentBlock } from '@/ds/components/ContentBlocks';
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
import { MarkdownEditor } from '@/ds/components/MarkdownEditor';
import { Notice } from '@/ds/components/Notice';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { IconBookmarkPlus } from '@/ds/icons/central/IconBookmarkPlus';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';

import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { IconDotGrid2x3 } from '@/ds/icons/central/IconDotGrid2x3';
import { IconRuler } from '@/ds/icons/central/IconRuler';
import { Icon } from '@/ds/icons/Icon';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';
import type { JsonSchema } from '@/utils/json-schema';
import type { RuleGroup } from '@/utils/rule-engine';
import { countLeafRules } from '@/utils/rule-engine';

export interface AgentCMSBlockProps {
  index: number;
  block: InstructionBlock;
  onBlockChange: (block: InstructionBlock) => void;
  onDelete?: (index: number) => void;
  onDereference?: (index: number, content: string) => void;
  onConvertToRef?: (sourceBlockId: string, promptBlockId: string) => void;
  placeholder?: string;
  className?: string;
  schema?: JsonSchema;
  autoFocus?: boolean;
  readOnly?: boolean;
}

interface InlineBlockContentProps {
  index: number;
  block: InlineInstructionBlock;
  onBlockChange: (block: InstructionBlock) => void;
  onConvertToRef?: (blockId: string) => void;
  placeholder?: string;
  dragHandleProps?: DraggableProvidedDragHandleProps | null;
  onDelete?: () => void;
  schema?: JsonSchema;
  autoFocus?: boolean;
  readOnly?: boolean;
}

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
}) => {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');

  const handleSubmit = useCallback(
    (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!name.trim()) return;
      onSave(name.trim(), description.trim());
    },
    [name, description, onSave],
  );

  useEffect(() => {
    if (!open) {
      setName('');
      setDescription('');
    }
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={isPending}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Save as prompt block</DialogTitle>
          <DialogDescription>Create a reusable prompt block from this content.</DialogDescription>
        </DialogHeader>
        <Form onSubmit={handleSubmit}>
          <DialogBody>
            <Field>
              <FieldLabel>Name</FieldLabel>
              <Input
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="e.g. Tone guidelines"
                autoFocus
              />
            </Field>
            <Field>
              <FieldLabel>Description (optional)</FieldLabel>
              <Input
                value={description}
                onChange={e => setDescription(e.target.value)}
                placeholder="Brief description"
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
            <DialogAction type="submit" disabled={!name.trim()}>
              Save
            </DialogAction>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
};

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
const BlockActions = ({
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
    <div className="absolute top-0 right-0 z-10 flex items-center">
      {(canSetConditions || canSave || onDelete) && (
        <div className="opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 has-data-popup-open:opacity-100 motion-reduce:transition-none">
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
        </div>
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
    </div>
  );
};

// An empty schema still highlights {{name}} variables when the host declares none.
const ANY_VARIABLES: JsonSchema = { type: 'object', properties: {} };

const InlineBlockContent = ({
  index,
  block,
  onBlockChange,
  onConvertToRef,
  placeholder,
  dragHandleProps,
  onDelete,
  schema,
  autoFocus = false,
  readOnly = false,
}: InlineBlockContentProps) => {
  const label = `Block ${index + 1}`;

  const handleContentChange = (content: string) => {
    onBlockChange({ ...block, content });
  };

  const handleRulesChange = (ruleGroup: RuleGroup | undefined) => {
    onBlockChange({ ...block, rules: ruleGroup });
  };

  return (
    <>
      <div className="group relative">
        {!readOnly && (
          <div className="absolute top-1 -left-6 flex flex-col items-center opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100">
            <div
              {...dragHandleProps}
              className={cn('cursor-grab active:cursor-grabbing', quietTextHover, controlStateColorTransition)}
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <Icon>
                    <IconDotGrid2x3 />
                  </Icon>
                </TooltipTrigger>
                <TooltipContent side="left">Drag to reorder</TooltipContent>
              </Tooltip>
            </div>
          </div>
        )}

        {!readOnly && (
          <BlockActions
            // Remounts when saving is turned off, so a Save dialog it had open doesn't come back with it.
            key={onConvertToRef ? 'can-save' : 'no-save'}
            label={label}
            block={block}
            schema={schema}
            onRulesChange={handleRulesChange}
            onConvertToRef={onConvertToRef}
            onDelete={onDelete}
          />
        )}

        {countLeafRules(block.rules) > 0 && (
          <Txt as="p" variant="meta" tone="muted" className="pb-1">
            Only when its conditions match
          </Txt>
        )}
        {/* Room on the right for the actions menu, so the text never runs under it. */}
        <div className={readOnly ? undefined : 'pr-8'}>
          <MarkdownEditor
            // The editor keeps the label it mounted with, so a block that moves needs a fresh one.
            key={label}
            variant="inline"
            minLines={1}
            aria-label={label}
            value={block.content}
            onChange={handleContentChange}
            placeholder={placeholder}
            variables={schema ?? ANY_VARIABLES}
            autoFocus={autoFocus}
            editable={!readOnly}
          />
        </div>
      </div>
    </>
  );
};

export const AgentCMSBlock = ({
  index,
  block,
  onBlockChange,
  onDelete,
  onDereference,
  onConvertToRef,
  placeholder,
  className,
  schema,
  autoFocus,
  readOnly = false,
}: AgentCMSBlockProps) => {
  if (block.type === 'prompt_block_ref') {
    return (
      <AgentCMSRefBlock
        index={index}
        block={block}
        onBlockChange={onBlockChange}
        onDelete={readOnly ? undefined : onDelete}
        onDereference={readOnly ? undefined : onDereference}
        className={className}
        schema={schema}
        readOnly={readOnly}
      />
    );
  }

  return (
    <ContentBlock index={index} draggableId={block.id} className={cn('', className)}>
      {(dragHandleProps: DraggableProvidedDragHandleProps | null) => (
        <InlineBlockContent
          index={index}
          block={block}
          onBlockChange={onBlockChange}
          onConvertToRef={
            onConvertToRef ? (promptBlockId: string) => onConvertToRef(block.id, promptBlockId) : undefined
          }
          placeholder={placeholder}
          dragHandleProps={dragHandleProps}
          onDelete={onDelete ? () => onDelete(index) : undefined}
          schema={schema}
          autoFocus={autoFocus}
          readOnly={readOnly}
        />
      )}
    </ContentBlock>
  );
};
