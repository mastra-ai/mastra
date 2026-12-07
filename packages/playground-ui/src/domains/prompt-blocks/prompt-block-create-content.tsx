import type { CreateStoredPromptBlockParams } from '@mastra/client-js';
import { AgentEditLayout } from './edit-layout';

import { PromptBlockEditMain } from './prompt-block-edit-page/prompt-block-edit-main';
import { PromptBlockEditSidebar } from './prompt-block-edit-page/prompt-block-edit-sidebar';
import { usePromptBlockEditForm } from './prompt-block-edit-page/use-prompt-block-edit-form';
import { Form } from '@/ds/components/Form';
import { toast } from '@/utils/toast';

export interface PromptBlockCreateContentProps {
  /** Creates the block and resolves with it. A rejection keeps the form and says why. */
  onCreate: (params: CreateStoredPromptBlockParams) => Promise<{ id: string }>;
  /** Called with the new block once it is created, e.g. to open it. */
  onSuccess?: (block: { id: string }) => void;
}

export function PromptBlockCreateContent({ onCreate, onSuccess }: PromptBlockCreateContentProps) {
  const { form } = usePromptBlockEditForm();

  const handleCreate = async () => {
    const isValid = await form.trigger();
    if (!isValid) {
      toast.error('Please fill in all required fields');
      return;
    }

    const values = form.getValues();
    try {
      const created = await onCreate({
        name: values.name,
        description: values.description || undefined,
        content: values.content,
        rules: values.rules || undefined,
        requestContextSchema: (values.variables as Record<string, unknown>) || undefined,
      });
      toast.success('Prompt block created successfully');
      onSuccess?.(created);
    } catch (error) {
      toast.error(`Failed to create prompt block: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  };

  return (
    <AgentEditLayout leftSlot={<PromptBlockEditSidebar form={form} onPublish={handleCreate} />}>
      <Form className="h-full">
        <PromptBlockEditMain form={form} />
      </Form>
    </AgentEditLayout>
  );
}
