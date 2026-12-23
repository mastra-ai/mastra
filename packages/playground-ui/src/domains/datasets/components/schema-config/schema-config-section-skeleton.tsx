'use client';

import { SchemaConfigSectionTrigger } from './schema-config-section-trigger';
import { Collapsible } from '@/ds/components/Collapsible';

/** The schema section while the host loads the workflows it can import from: collapsed and disabled. */
export function SchemaConfigSectionSkeleton() {
  return (
    <Collapsible open={false}>
      <SchemaConfigSectionTrigger disabled />
    </Collapsible>
  );
}
