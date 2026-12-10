import type { ReactNode } from 'react';
import { ScrollArea, ScrollAreaViewport } from '@/ds/components/ScrollArea';

/** The bordered, scrolling box holding the skills list. `fill` stretches it for an empty state. */
export function SkillListFrame({ fill = false, children }: { fill?: boolean; children: ReactNode }) {
  return (
    <ScrollArea frame="border" className="flex-1">
      <ScrollAreaViewport fill={fill}>{children}</ScrollAreaViewport>
    </ScrollArea>
  );
}
