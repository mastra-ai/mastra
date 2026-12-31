import { insertionLineClass } from './insertion-line';
import { Button } from '@/ds/components/Button';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { transitions } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

/**
 * A pointer shortcut on the hairline above a row: hovering it shows the insertion line and a + in its middle, like
 * the dashboard editor's + between widgets. Touch and keyboard reach the same action from the grip's menu, so it stays
 * out of the tab order and the accessibility tree.
 */
export function InsertHere({ onInsert }: { onInsert: () => void }) {
  return (
    <div className="group/insert absolute inset-x-0 -top-2 z-10 hidden h-4 pointer-fine:block">
      <span
        aria-hidden
        className={cn(insertionLineClass, 'top-1/2 group-hover/insert:opacity-100 group-hover/insert:delay-100')}
      />
      <span
        className={cn(
          'pointer-events-none absolute top-1/2 left-1/2 -translate-1/2 opacity-0 group-hover/insert:pointer-events-auto group-hover/insert:opacity-100 group-hover/insert:delay-100',
          transitions.opacity,
          'duration-fast motion-reduce:transition-none',
        )}
      >
        <Button type="button" size="icon-sm" tabIndex={-1} aria-hidden tooltip="Add rule here" onClick={onInsert}>
          <IconPlusMedium />
        </Button>
      </span>
    </div>
  );
}
