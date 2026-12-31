import type { ComponentProps } from 'react';
import type { ExtraProps } from 'react-markdown';
import { downloadTableCsv } from './table-csv';
import { Button } from '@/ds/components/Button';
import { ButtonsGroup } from '@/ds/components/ButtonsGroup';
import { CopyButton } from '@/ds/components/CopyButton';
import { IconArrowInbox } from '@/ds/icons/central/IconArrowInbox';
import { transitions } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

const actionClassName = 'pointer-coarse:min-h-11 pointer-coarse:min-w-11';

/**
 * The actions float over the table's top edge: they take no room, and fit between the letters of the line above and
 * those of the headings. A table that opens the text shows them over its last heading instead, only while in use.
 * On touch, where they never hide, they follow the table on a line of their own.
 */
export function MarkdownTable({ node, children }: ComponentProps<'table'> & ExtraProps) {
  const markdown = node?.properties.tableMarkdown;
  const csv = node?.properties.tableCsv;

  return (
    // The minimum is the width of the actions, so a table of one short column does not push them out of its box.
    <div data-slot="markdown-table" className="group/table relative w-fit max-w-full min-w-17">
      <div className="max-w-full overflow-x-auto">
        <table className="my-0 table min-w-full">{children}</table>
      </div>
      {typeof markdown === 'string' && typeof csv === 'string' && (
        <ButtonsGroup
          size="sm"
          aria-label="Table actions"
          data-markdown-table-actions
          className={cn(
            // One em up is the only height that clears both lines: any higher covers descenders, any lower capitals.
            // The buttons draw the edge, so the shadow brings none of its own.
            'absolute top-[-1em] right-1.5 rounded-full bg-card shadow-raised [--surface-rim:transparent]',
            'pointer-coarse:static pointer-coarse:mt-1 pointer-coarse:ml-auto',
            // Nothing above to float into: a scroller that starts here would cut them off.
            'pointer-fine:group-first/table:top-1.5',
            // The mouse leaves focus on the button it pressed: only a keyboard's focus keeps them on screen.
            'group-hover/table:opacity-100 group-has-focus-visible/table:opacity-100 pointer-fine:opacity-0',
            transitions.opacity,
          )}
        >
          <CopyButton
            content={markdown}
            tooltip="Copy table as markdown"
            copyMessage="Copied table markdown"
            variant="ghost"
            className={actionClassName}
          />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            tooltip="Download CSV"
            aria-label="Download CSV"
            onClick={() => downloadTableCsv(csv)}
            className={actionClassName}
          >
            <IconArrowInbox />
          </Button>
        </ButtonsGroup>
      )}
    </div>
  );
}
