import { cn } from '@/utils/cn';

export interface WorkflowsListTreeConnectorProps {
  /** One entry per ancestor level: whether that ancestor has more siblings below, so its guide line passes here. */
  guides: boolean[];
  isLastChild: boolean;
}

/**
 * Tree connector for nested rows: one vertical guide per ancestor level that has more siblings below, then a ├ stub
 * (└ for the last child) linking the row to its parent. Overshooting vertical margins let the lines span the full row
 * height; the cell's overflow clipping trims the excess.
 */
export function WorkflowsListTreeConnector({ guides, isLastChild }: WorkflowsListTreeConnectorProps) {
  return (
    <span aria-hidden className="-my-6 flex shrink-0 self-stretch">
      {guides.map((show, index) => (
        <span key={index} className={cn('w-6', show && 'border-l border-border')} />
      ))}
      <span className="relative w-6">
        <span className={cn('absolute top-0 left-0 border-l border-border', isLastChild ? 'h-1/2' : 'h-full')} />
        <span className="absolute top-1/2 left-0 w-3.5 border-b border-border" />
      </span>
    </span>
  );
}
