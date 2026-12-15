import type { ExperimentNotFoundProps } from './experiment-page-error';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { useLinkComponent } from '@/lib/framework';

/** The experiment page body when no experiment has the id, or its dataset is gone. */
export function ExperimentNotFound({ experimentId, experimentsHref }: ExperimentNotFoundProps) {
  const { Link } = useLinkComponent();
  return (
    <EmptyState
      variant="fill"
      layout="split"
      iconSlot={<EmptyStateArt name="experiments" />}
      titleSlot="Experiment not found"
      descriptionSlot={`No experiment with id "${experimentId}".`}
      actionSlot={
        <Button render={<Link href={experimentsHref} />} icon={<IconArrowLeft />}>
          Back to experiments
        </Button>
      }
    />
  );
}
