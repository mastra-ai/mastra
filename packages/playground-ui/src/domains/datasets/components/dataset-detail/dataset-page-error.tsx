import type { ReactNode } from 'react';
import { Button } from '@/ds/components/Button';
import { EmptyState } from '@/ds/components/EmptyState';
import { EmptyStateArt } from '@/ds/components/EmptyStateArt';
import { LoadErrorState } from '@/ds/components/LoadErrorState';
import { IconArrowLeft } from '@/ds/icons/central/IconArrowLeft';
import { useLinkComponent } from '@/lib/framework';
import { is404NotFoundError } from '@/utils/errors';

export interface DatasetPageErrorProps {
  /** What loading the dataset failed with. */
  error: unknown;
  datasetId: string;
  /** Where "Back to datasets" goes when the dataset does not exist. */
  datasetsHref: string;
  /** Shown when the session expired, with the host's way to log in again, e.g. `SessionExpired`. */
  sessionExpired?: ReactNode;
}

/** The dataset page body when the dataset failed to load, or does not exist. */
export function DatasetPageError({ error, datasetId, datasetsHref, sessionExpired }: DatasetPageErrorProps) {
  const { Link } = useLinkComponent();

  if (is404NotFoundError(error)) {
    return (
      <EmptyState
        variant="fill"
        layout="split"
        iconSlot={<EmptyStateArt name="datasets" />}
        titleSlot="Dataset not found"
        descriptionSlot={`No dataset with id "${datasetId}".`}
        actionSlot={
          <Button render={<Link href={datasetsHref} />} icon={<IconArrowLeft />}>
            Back to datasets
          </Button>
        }
      />
    );
  }

  return (
    <LoadErrorState
      title="Failed to load dataset"
      error={error}
      resource="datasets"
      art="datasets"
      sessionExpired={sessionExpired}
    />
  );
}
