'use client';

import type { DatasetExperiment } from '@mastra/client-js';
import { ExperimentStatusIcon } from './experiment-stats';
import { Breadcrumb, Crumb } from '@/ds/components/Breadcrumb';
import { Metadata } from '@/ds/components/Metadata';
import { Txt } from '@/ds/components/Txt';
import { ExperimentsIcon } from '@/ds/icons/ExperimentsIcon';
import { useLinkComponent } from '@/lib/framework';

export interface ExperimentBreadcrumbsProps {
  /** Where the "Experiments" crumb leads. */
  experimentsHref: string;
  experiment: DatasetExperiment;
}

const shortIdOf = (experimentId: string) => (experimentId.length > 8 ? `${experimentId.slice(0, 8)}...` : experimentId);

function ExperimentItemCount({ experiment }: { experiment: DatasetExperiment }) {
  return (
    <Txt as="span" variant="caption" tone="muted" className="tabular-nums">
      <Metadata>
        <Metadata.Item>
          {experiment.totalItems} {experiment.totalItems === 1 ? 'item' : 'items'}
        </Metadata.Item>
        {experiment.failedCount > 0 && <Metadata.Item>{experiment.failedCount} errored</Metadata.Item>}
      </Metadata>
    </Txt>
  );
}

function ExperimentsCrumb({ experimentsHref }: { experimentsHref: string }) {
  const { Link } = useLinkComponent();
  return (
    <Crumb as={Link} href={experimentsHref} icon={<ExperimentsIcon />}>
      Experiments
    </Crumb>
  );
}

/** "Experiments / <status> <name> <item count>"; the count appears once the run settles. */
export function ExperimentBreadcrumbs({ experimentsHref, experiment }: ExperimentBreadcrumbsProps) {
  const settled = experiment.status !== 'running' && experiment.status !== 'pending';

  return (
    <Breadcrumb label="Breadcrumb" className="min-w-0 flex-1 overflow-hidden" listClassName="min-w-0">
      <ExperimentsCrumb experimentsHref={experimentsHref} />
      <Crumb
        as="span"
        isCurrent
        icon={<ExperimentStatusIcon status={experiment.status} />}
        action={settled ? <ExperimentItemCount experiment={experiment} /> : undefined}
      >
        {experiment.name || shortIdOf(experiment.id)}
      </Crumb>
    </Breadcrumb>
  );
}

export interface ExperimentBreadcrumbsSkeletonProps {
  /** Where the "Experiments" crumb leads. */
  experimentsHref: string;
  /** The id the host asked for; the current crumb shows its short form. */
  experimentId: string;
}

/** The breadcrumbs while the host loads the experiment, or when it cannot show it (missing, forbidden). */
export function ExperimentBreadcrumbsSkeleton({ experimentsHref, experimentId }: ExperimentBreadcrumbsSkeletonProps) {
  return (
    <Breadcrumb label="Breadcrumb" className="min-w-0 flex-1 overflow-hidden" listClassName="min-w-0">
      <ExperimentsCrumb experimentsHref={experimentsHref} />
      <Crumb as="span" isCurrent>
        {shortIdOf(experimentId)}
      </Crumb>
    </Breadcrumb>
  );
}
