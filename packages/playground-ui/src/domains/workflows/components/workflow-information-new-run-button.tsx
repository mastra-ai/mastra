import { useWorkflowInformationRunPanel } from './workflow-information-run-panel-context';

import { Button } from '@/ds/components/Button';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { useLinkComponent } from '@/lib/framework';

export interface WorkflowInformationNewRunButtonProps {
  workflowId: string;
  /** Resets what the page holds of the open run, as the link leads back to the run form. */
  onClick: () => void;
}

/** Leaves the open run for a new one, unfolding the run panel. Goes in `WorkflowInformation.RunPanel`'s actions. */
export function WorkflowInformationNewRunButton({ workflowId, onClick }: WorkflowInformationNewRunButtonProps) {
  const { Link, paths } = useLinkComponent();
  const runPanel = useWorkflowInformationRunPanel();

  return (
    <Button
      render={<Link href={`${paths.workflowLink(workflowId)}/graph`} />}
      variant="ghost"
      size="icon-md"
      tooltip="New workflow run"
      onClick={() => {
        runPanel.open();
        onClick();
      }}
    >
      <IconPlusMedium />
    </Button>
  );
}
