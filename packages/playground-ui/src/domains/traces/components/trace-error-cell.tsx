import type { ReactNode } from 'react';
import { TraceErrorPreview } from './trace-error-details';
import { DataList } from '@/ds/components/DataList';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/ds/components/HoverCard';

export interface TraceErrorCellProps {
  /** The stored preview, shown in the cell. */
  errorPreview: string;
  /**
   * The card's content, mounted only while it is open, so a host part that loads the full error
   * (`TraceErrorDetails`) asks for it on first hover. Defaults to the stored preview.
   */
  details?: ReactNode;
}

/** Output cell of a failed row: the error preview, and the full error in a hover card. */
export function TraceErrorCell({ errorPreview, details }: TraceErrorCellProps) {
  return (
    <HoverCard>
      <HoverCardTrigger
        render={
          <DataList.TextCell font="mono" className="text-destructive-foreground">
            {errorPreview}
          </DataList.TextCell>
        }
      />
      <HoverCardContent
        side="bottom"
        align="start"
        showArrow={false}
        className="w-100 p-0"
        // The card is portaled, but React still bubbles its clicks to the row button.
        onClick={event => event.stopPropagation()}
      >
        {details ?? <TraceErrorPreview errorPreview={errorPreview} />}
      </HoverCardContent>
    </HoverCard>
  );
}
