'use client';

import type { DatasetExperiment } from '@mastra/client-js';
import { shortIdOf } from '../utils/short-experiment-id';
import { ExperimentItemCount } from './experiment-item-count';
import { ExperimentStatusIcon } from './experiment-stats';
import { ExperimentsCrumb } from './experiments-crumb';
import { Breadcrumb, Crumb } from '@/ds/components/Breadcrumb';

export interface ExperimentBreadcrumbsProps {
  /** Where the "Experiments" crumb leads. */
  experimentsHref: string;
  experiment: DatasetExperiment;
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
