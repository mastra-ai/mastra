import type { ReactNode } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import { SectionHeader } from '../section-header';
import { PromptBlockVariablesEditor } from './prompt-block-variables-editor';
import type { PromptBlockFormValues } from './utils/form-validation';
import { Button } from '@/ds/components/Button';
import { Field, FieldError, FieldLabel } from '@/ds/components/Field';
import { InlineCode } from '@/ds/components/InlineCode';
import { Input } from '@/ds/components/Input';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { Textarea } from '@/ds/components/Textarea';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconFloppyDisk1 } from '@/ds/icons/central/IconFloppyDisk1';
import { usePendingAction } from '@/hooks/use-pending-action';

interface PromptBlockEditSidebarProps {
  form: UseFormReturn<PromptBlockFormValues>;
  /** Publishes the block, or creates it in create mode. The button shows its progress until the promise settles. */
  onPublish: () => Promise<void>;
  /** Saves the edits as a draft, in edit mode. The button shows its progress until the promise settles. */
  onSaveDraft?: () => Promise<void>;
  isDirty?: boolean;
  hasDraft?: boolean;
  mode?: 'create' | 'edit';
  /** Key that changes when form is reset with new data, forces JSONSchemaForm to remount */
  formResetKey?: number;
  /**
   * The agents that use the block, shown in edit mode under "Used by": `PromptBlockUsedBy`, or its
   * skeleton or error while the host loads them. Leave it out to hide the section.
   */
  usedBySlot?: ReactNode;
}

export function PromptBlockEditSidebar({
  form,
  onPublish,
  onSaveDraft,
  isDirty = false,
  hasDraft = false,
  mode = 'create',
  formResetKey = 0,
  usedBySlot,
}: PromptBlockEditSidebarProps) {
  const {
    register,
    formState: { errors },
  } = form;
  const publishing = usePendingAction(onPublish);
  const savingDraft = usePendingAction(onSaveDraft ?? (() => Promise.resolve()));

  return (
    <div className="flex h-full flex-col">
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-4 p-4">
          <SectionHeader title="Configuration" subtitle="Define your prompt block's name and description." />

          <Field invalid={Boolean(errors.name)}>
            <FieldLabel required>Name</FieldLabel>
            <Input placeholder="My Prompt Block" required {...register('name')} />
            <FieldError>{errors.name?.message}</FieldError>
          </Field>

          <Field invalid={Boolean(errors.description)}>
            <FieldLabel>Description</FieldLabel>
            <Textarea placeholder="Describe what this prompt block does" {...register('description')} />
            <FieldError>{errors.description?.message}</FieldError>
          </Field>
        </div>

        <div className="flex flex-col gap-4 border-t border-border p-4">
          <SectionHeader
            title="Variables"
            subtitle={
              <>
                Define variables for this prompt block. Use{' '}
                <InlineCode size="label" tone="ink">
                  {'{{variableName}}'}
                </InlineCode>{' '}
                syntax in your content.
              </>
            }
          />

          <PromptBlockVariablesEditor form={form} resetKey={formResetKey} />
        </div>

        {mode === 'edit' && usedBySlot && (
          <div className="flex flex-col gap-3 border-t border-border p-4">
            <SectionHeader title="Used by" subtitle="Agents that reference this prompt block." />
            {usedBySlot}
          </div>
        )}
      </ScrollArea>

      <div className="shrink-0 p-4">
        {mode === 'edit' && onSaveDraft ? (
          <div className="flex gap-2">
            <Button
              onClick={() => void savingDraft.run()}
              disabled={!isDirty || publishing.isRunning}
              className="flex-1"
              icon={<IconFloppyDisk1 />}
              loading={savingDraft.isRunning}
            >
              Save
            </Button>
            <Button
              variant="primary"
              onClick={() => void publishing.run()}
              disabled={(!hasDraft && !isDirty) || savingDraft.isRunning}
              className="flex-1"
              icon={<IconCheckmark2Medium />}
              loading={publishing.isRunning}
            >
              Publish
            </Button>
          </div>
        ) : (
          <Button
            variant="primary"
            onClick={() => void publishing.run()}
            className="w-full"
            icon={<IconCheckmark2Medium />}
            loading={publishing.isRunning}
          >
            Create prompt block
          </Button>
        )}
      </div>
    </div>
  );
}
