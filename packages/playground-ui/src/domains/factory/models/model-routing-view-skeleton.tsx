import type { ReactNode } from 'react';

import { SettingsSubsection } from '../preferences/settings-subsection';

import { ModelRoutingSkeleton } from './model-routing-skeleton';
import { DESCRIPTION, TITLE } from './model-routing-view-root';
import { Skeleton } from '@/ds/components/Skeleton';

/** While the Factory's routing loads. `providers` stands in for each card's providers, e.g. `ProviderList.Skeleton`. */
export function ModelRoutingViewSkeleton({ providers }: { providers?: ReactNode }) {
  return (
    <SettingsSubsection
      scope="factory"
      title={TITLE}
      description={DESCRIPTION}
      action={<Skeleton className="h-control-md w-72 rounded-full motion-reduce:before:animate-none" />}
    >
      <ModelRoutingSkeleton providers={providers} />
    </SettingsSubsection>
  );
}
