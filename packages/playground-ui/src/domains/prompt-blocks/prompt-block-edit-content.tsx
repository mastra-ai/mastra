import type {
  PromptBlockVersionResponse,
  StoredPromptBlockResponse,
  UpdateStoredPromptBlockParams,
} from '@mastra/client-js';
import type { ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { AgentEditLayout } from './edit-layout';
import { PromptBlockEditMain } from './prompt-block-edit-page/prompt-block-edit-main';
import { PromptBlockEditSidebar } from './prompt-block-edit-page/prompt-block-edit-sidebar';
import { usePromptBlockEditForm } from './prompt-block-edit-page/use-prompt-block-edit-form';
import type { PromptBlockFormValues } from './prompt-block-edit-page/utils/form-validation';
import { promptBlockHasDraft } from './prompt-block-has-draft';
import { Button } from '@/ds/components/Button';
import { Form } from '@/ds/components/Form';
import { Notice } from '@/ds/components/Notice';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';
import { IconRocket } from '@/ds/icons/central/IconRocket';
import { usePendingAction } from '@/hooks/use-pending-action';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/utils/toast';

function buildUpdateParams(values: PromptBlockFormValues): UpdateStoredPromptBlockParams {
  return {
    name: values.name,
    description: values.description || undefined,
    content: values.content,
    rules: values.rules || undefined,
    requestContextSchema: (values.variables as Record<string, unknown>) || undefined,
  };
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');

export interface PromptBlockEditContentProps {
  block: StoredPromptBlockResponse;
  /** The version picked in the version menu; leave it out to edit the latest. */
  version?: PromptBlockVersionResponse;
  /** The newest version's id; a picked version that isn't it is a previous version. */
  latestVersionId?: string;
  /** Goes back to the latest version. */
  onClearVersion: () => void;
  /** Saves the edits as a draft, which makes a new version. A rejection keeps the edits and says why. */
  onSaveDraft: (params: UpdateStoredPromptBlockParams) => Promise<void>;
  /** Saves the edits and publishes the version that makes. On success the page goes back to the list. */
  onPublish: (params: UpdateStoredPromptBlockParams) => Promise<void>;
  /** Publishes a previous version as it is. On success the page goes back to the list. */
  onPublishVersion: (versionId: string) => Promise<void>;
  /** The agents that use the block: `PromptBlockUsedBy`, or its skeleton or error. */
  usedBySlot?: ReactNode;
}

export function PromptBlockEditContent({
  block,
  version,
  latestVersionId,
  onClearVersion,
  onSaveDraft,
  onPublish,
  onPublishVersion,
  usedBySlot,
}: PromptBlockEditContentProps) {
  const { navigate, paths } = useLinkComponent();
  const publishVersion = usePendingAction(onPublishVersion, {
    onError: error => toast.error(`Failed to publish version: ${errorMessage(error)}`),
  });

  const isViewingPreviousVersion = version !== undefined && version.id !== latestVersionId;
  const isPublished = version !== undefined && version.id === block.activeVersionId;
  const dataSource = version ?? block;

  const initialValues: PromptBlockFormValues = useMemo(
    () => ({
      name: dataSource.name || '',
      description: dataSource.description || '',
      content: dataSource.content || '',
      rules: dataSource.rules,
      variables: dataSource.requestContextSchema as PromptBlockFormValues['variables'],
    }),
    [dataSource],
  );

  const { form } = usePromptBlockEditForm({ initialValues });
  const [formResetKey, setFormResetKey] = useState(0);

  const sourceKey = `${block.id}:${version?.id ?? 'latest'}`;
  const loadedSourceKey = useRef(sourceKey);

  useEffect(() => {
    // A refetch of the same source keeps unsaved edits; switching block or version replaces them.
    const sameSource = loadedSourceKey.current === sourceKey;
    loadedSourceKey.current = sourceKey;
    form.reset(initialValues, { keepDirtyValues: sameSource });
    setFormResetKey(prev => prev + 1);
  }, [initialValues, form, sourceKey]);

  const validate = async () => {
    const isValid = await form.trigger();
    if (!isValid) toast.error('Please fill in all required fields');
    return isValid;
  };

  const handleSaveDraft = async () => {
    if (!(await validate())) return;
    const submitted = form.getValues();
    try {
      await onSaveDraft(buildUpdateParams(submitted));
    } catch (error) {
      toast.error(`Failed to save draft: ${errorMessage(error)}`);
      return;
    }
    // Only what was sent counts as saved; edits typed during the request stay dirty.
    form.reset(submitted, { keepValues: true });
    toast.success('Draft saved');
  };

  const handlePublish = async () => {
    if (!(await validate())) return;
    try {
      await onPublish(buildUpdateParams(form.getValues()));
    } catch (error) {
      toast.error(`Failed to publish: ${errorMessage(error)}`);
      return;
    }
    toast.success('Prompt block published');
    navigate(paths.promptBlocksLink());
  };

  const handlePublishVersion = async (versionId: string) => {
    if (!(await publishVersion.run(versionId))) return;
    toast.success('Version published');
    navigate(paths.promptBlocksLink());
  };

  return (
    <AgentEditLayout
      leftSlot={
        <PromptBlockEditSidebar
          form={form}
          onPublish={handlePublish}
          onSaveDraft={handleSaveDraft}
          isDirty={form.formState.isDirty}
          hasDraft={promptBlockHasDraft(block.activeVersionId, latestVersionId)}
          formResetKey={formResetKey}
          mode="edit"
          usedBySlot={usedBySlot}
        />
      }
    >
      {isViewingPreviousVersion && (
        <Notice variant="info" title="This is a previous version" className="m-4 mb-0">
          <Notice.Message>You are seeing a specific version of the prompt block.</Notice.Message>
          <div className="flex gap-2">
            <Button icon={<IconEyeOpen />} type="button" variant="default" size="sm" onClick={onClearVersion}>
              View latest version
            </Button>
            <Button
              icon={<IconRocket />}
              type="button"
              variant="default"
              size="sm"
              onClick={() => void handlePublishVersion(version.id)}
              disabled={isPublished}
              loading={publishVersion.isRunning}
            >
              Publish this version
            </Button>
          </div>
        </Notice>
      )}
      <Form className="h-full">
        <PromptBlockEditMain form={form} formResetKey={formResetKey} sourceKey={sourceKey} />
      </Form>
    </AgentEditLayout>
  );
}
