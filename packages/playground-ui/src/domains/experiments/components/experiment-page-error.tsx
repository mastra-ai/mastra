import { LoadError } from '@/domains/datasets/components/load-error';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { useLinkComponent } from '@/lib/framework';
import { is404NotFoundError } from '@/utils/errors';

export interface ExperimentNotFoundProps {
  experimentId: string;
  /** Where "Back to experiments" goes. */
  experimentsHref: string;
}

/** The experiment page body when no experiment has the id, or its dataset is gone. */
export function ExperimentNotFound({ experimentId, experimentsHref }: ExperimentNotFoundProps) {
  const { Link } = useLinkComponent();
  return (
    <div className="flex h-full items-center justify-center">
      <EmptyState
        titleSlot="Experiment not found"
        descriptionSlot={`No experiment with id "${experimentId}".`}
        actionSlot={
          <Button render={<Link href={experimentsHref} />} icon={<IconArrowLeft />}>
            Back to experiments
          </Button>
        }
      />
    </div>
  );
}

export interface ExperimentPageErrorProps extends ExperimentNotFoundProps {
  /** What loading the experiment failed with. */
  error: unknown;
}

/** The experiment page body when the experiment failed to load: not found, an expired session, a missing permission, or the server's reason. */
export function ExperimentPageError({ error, experimentId, experimentsHref }: ExperimentPageErrorProps) {
  if (is404NotFoundError(error)) {
    return <ExperimentNotFound experimentId={experimentId} experimentsHref={experimentsHref} />;
  }
  return (
    <div className="flex h-full items-center justify-center">
      <LoadError error={error} resource="datasets" title="Failed to load experiment" />
    </div>
  );
}
