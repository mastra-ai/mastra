import type { UpdateStoredPromptBlockParams } from '@mastra/client-js';
import { useFormState } from 'react-hook-form';
import { errorMessage } from './error-message';
import { usePromptBlockEditContext } from './prompt-block-edit-context';
import { promptBlockParams } from './prompt-block-form-values';
import { validatePromptBlockForm } from './validate-prompt-block-form';
import { Button } from '@/ds/components/Button';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { IconFloppyDisk1 } from '@/ds/icons/central/IconFloppyDisk1';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

/**
 * Makes what was sent the form's new baseline and works out afresh what differs from it. It overrides the form's own
 * `resetOptions`, which keep the dirty state for a refetch: kept here, the saved fields would still count as changed,
 * and a later refetch would leave them as the person typed them.
 */
const SAVED = { keepValues: true, keepDirty: false, keepDirtyValues: false } as const;

export interface PromptBlockEditSaveActionsProps {
  /**
   * The block has a version newer than its published one, so Publish is offered without new edits: the block's own
   * `hasDraft`, as the server sends it.
   */
  hasDraft?: boolean;
  /** Holds both actions off, e.g. while the host is writing the block from elsewhere on the page. */
  disabled?: boolean;
  /** Saves the edits as a draft, which makes a new version. A rejection keeps the edits and says why. */
  onSaveDraft: (params: UpdateStoredPromptBlockParams) => Promise<void>;
  /** Saves the edits and publishes the version that makes. A rejection keeps the edits and says why. */
  onPublish: (params: UpdateStoredPromptBlockParams) => Promise<void>;
}

/** Save and Publish for an existing block. One runs at a time, each busy until the host's callback settles. */
export function PromptBlockEditSaveActions({
  hasDraft = false,
  disabled = false,
  onSaveDraft,
  onPublish,
}: PromptBlockEditSaveActionsProps) {
  const { form } = usePromptBlockEditContext();
  const { isDirty } = useFormState({ control: form.control });

  const savingDraft = usePendingAction(
    async () => {
      if (!(await validatePromptBlockForm(form))) return;
      const submitted = form.getValues();
      await onSaveDraft(promptBlockParams(submitted));
      // Only what was sent counts as saved: what was typed while the save was on its way stays dirty.
      form.reset(submitted, SAVED);
      toast.success('Draft saved');
    },
    { onError: error => toast.error(`Failed to save draft: ${errorMessage(error)}`) },
  );

  const publishing = usePendingAction(
    async () => {
      if (!(await validatePromptBlockForm(form))) return;
      const submitted = form.getValues();
      await onPublish(promptBlockParams(submitted));
      // Published edits are saved ones, for a host that stays on the page; what was typed meanwhile stays dirty.
      form.reset(submitted, SAVED);
      toast.success('Prompt block published');
    },
    { onError: error => toast.error(`Failed to publish: ${errorMessage(error)}`) },
  );

  return (
    <div className="flex gap-2">
      <Button
        onClick={() => void savingDraft.run()}
        disabled={!isDirty || disabled || publishing.isRunning}
        className="flex-1"
        icon={<IconFloppyDisk1 />}
        loading={savingDraft.isRunning}
      >
        Save
      </Button>
      <Button
        variant="primary"
        onClick={() => void publishing.run()}
        disabled={(!hasDraft && !isDirty) || disabled || savingDraft.isRunning}
        className="flex-1"
        icon={<IconCheckmark2Medium />}
        loading={publishing.isRunning}
      >
        Publish
      </Button>
    </div>
  );
}
