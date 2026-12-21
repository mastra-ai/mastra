import type { CreateStoredPromptBlockParams } from '@mastra/client-js';
import { errorMessage } from './error-message';
import { usePromptBlockEditContext } from './prompt-block-edit-context';
import { promptBlockParams } from './prompt-block-form-values';
import { validatePromptBlockForm } from './validate-prompt-block-form';
import { Button } from '@/ds/components/Button';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

export interface PromptBlockEditCreateActionProps {
  /** Creates the block from the form. A rejection keeps the form and says why. */
  onCreate: (params: CreateStoredPromptBlockParams) => Promise<void>;
}

/** Creates a block from the form, busy until the host's callback settles. */
export function PromptBlockEditCreateAction({ onCreate }: PromptBlockEditCreateActionProps) {
  const { form } = usePromptBlockEditContext();
  const creating = usePendingAction(
    async () => {
      if (!(await validatePromptBlockForm(form))) return;
      await onCreate(promptBlockParams(form.getValues()));
      toast.success('Prompt block created successfully');
    },
    { onError: error => toast.error(`Failed to create prompt block: ${errorMessage(error)}`) },
  );

  return (
    <Button
      variant="primary"
      onClick={() => void creating.run()}
      className="w-full"
      icon={<IconCheckmark2Medium />}
      loading={creating.isRunning}
    >
      Create prompt block
    </Button>
  );
}
