'use client';

import { Collapsible, CollapsibleTrigger } from '@/ds/components/Collapsible';
import { DisclosureChevron } from '@/ds/components/DisclosureChevron';
import { quietTextHover } from '@/ds/primitives/typography';
import { cn } from '@/utils/cn';

export function SchemaConfigSectionTrigger({ disabled }: { disabled?: boolean }) {
  return (
    <CollapsibleTrigger
      disabled={disabled}
      className={cn(quietTextHover, 'flex w-full items-center gap-2 py-2', 'text-subheading')}
    >
      <DisclosureChevron direction="right" className="size-4" />
      {SECTION_TITLE}
    </CollapsibleTrigger>
  );
}

export const SECTION_TITLE = 'Schema Configuration (Optional)';

/** The schema section while the host loads the workflows it can import from: collapsed and disabled. */
export const SchemaConfigSectionSkeleton = () => (
  <Collapsible open={false}>
    <SchemaConfigSectionTrigger disabled />
  </Collapsible>
);
