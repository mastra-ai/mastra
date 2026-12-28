import { errorMessage } from './error-message';
import { Button } from '@/ds/components/Button';
import { Notice } from '@/ds/components/Notice';
import { IconEyeOpen } from '@/ds/icons/central/IconEyeOpen';
import { IconRocket } from '@/ds/icons/central/IconRocket';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

export interface PromptBlockEditPreviousVersionNoticeProps {
  /** The version is the published one, so there is nothing to publish. */
  published: boolean;
  /** Holds publishing off, e.g. while the host is writing the block from elsewhere on the page. */
  disabled?: boolean;
  /** Goes back to the latest version. */
  onViewLatest: () => void;
  /** Publishes this version as it is. A rejection says why. */
  onPublish: () => Promise<void>;
}

/** Says the editor shows a previous version, and offers to publish it or go back to the latest. */
export function PromptBlockEditPreviousVersionNotice({
  published,
  disabled = false,
  onViewLatest,
  onPublish,
}: PromptBlockEditPreviousVersionNoticeProps) {
  const publishing = usePendingAction(
    async () => {
      await onPublish();
      toast.success('Version published');
    },
    { onError: error => toast.error(`Failed to publish version: ${errorMessage(error)}`) },
  );

  return (
    <Notice variant="info" title="This is a previous version">
      <Notice.Message>You are seeing a specific version of the prompt block.</Notice.Message>
      <div className="flex gap-2">
        <Button icon={<IconEyeOpen />} type="button" variant="default" size="sm" onClick={onViewLatest}>
          View latest version
        </Button>
        <Button
          icon={<IconRocket />}
          type="button"
          variant="default"
          size="sm"
          onClick={() => void publishing.run()}
          disabled={published || disabled}
          loading={publishing.isRunning}
        >
          Publish this version
        </Button>
      </div>
    </Notice>
  );
}
