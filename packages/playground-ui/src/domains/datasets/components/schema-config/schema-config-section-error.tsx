'use client';

import { LoadRetryNotice } from '../load-retry-notice';
import { SchemaConfigSectionTrigger } from './schema-config-section-trigger';
import { Collapsible } from '@/ds/components/Collapsible';

export interface SchemaConfigSectionErrorProps {
  /** Loads the workflows again (e.g. the workflows query's `refetch`). */
  onRetry: () => void;
}

/** The schema section when the host could not load the workflows it can import from: collapsed, why, and a retry. */
export function SchemaConfigSectionError({ onRetry }: SchemaConfigSectionErrorProps) {
  return (
    <div className="space-y-2">
      <Collapsible open={false}>
        <SchemaConfigSectionTrigger disabled />
      </Collapsible>
      <LoadRetryNotice message="Could not load the workflows to import schemas from." onRetry={onRetry} />
    </div>
  );
}
