'use client';

import { LoadRetryNotice } from '../load-retry-notice';
import { SchemaConfigSectionSkeleton } from './schema-config-section-trigger';

export interface SchemaConfigSectionErrorProps {
  /** Loads the workflows again (e.g. the workflows query's `refetch`). */
  onRetry: () => void;
}

/** The schema section when the host could not load the workflows it can import from: collapsed, why, and a retry. */
export function SchemaConfigSectionError({ onRetry }: SchemaConfigSectionErrorProps) {
  return (
    <div className="space-y-2">
      <SchemaConfigSectionSkeleton />
      <LoadRetryNotice message="Could not load the workflows to import schemas from." onRetry={onRetry} />
    </div>
  );
}
