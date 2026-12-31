import { insertionLineClass } from './insertion-line';
import type { RulePath } from './rule-tree';
import { dropZoneKey } from './use-rule-move';
import { cn } from '@/lib/utils';

/** The line in a gap that lights up while a moved row is over it, as in the dashboard editor. */
export function DropZone({ group, index }: { group: RulePath; index: number }) {
  return (
    <span
      aria-hidden
      data-drop-zone={dropZoneKey({ group, index })}
      className={cn(insertionLineClass, 'data-over:opacity-100')}
    />
  );
}
