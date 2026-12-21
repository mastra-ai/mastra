'use client';

import { CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';

export function SchemaConfigSectionTrigger({ disabled }: { disabled?: boolean }) {
  return (
    // A 36px row, so the section heading is as easy to hit as the fields under it.
    <CollapsibleTrigger disabled={disabled} variant="subheading" tone="muted" className="min-h-9">
      <DisclosureChevron direction="right" className="size-4" />
      {SECTION_TITLE}
    </CollapsibleTrigger>
  );
}

export const SECTION_TITLE = 'Schema Configuration (Optional)';
