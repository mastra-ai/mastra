import { Txt } from '@/ds/components/Txt';
import { cn } from '@/lib/utils';

export interface DataDetailsPanelHeadingProps {
  className?: string;
  /** `title` names the panel itself (a settings panel) in ink at `subheading` size, its icon centred on the line.
   * By default the heading is a muted label for the record shown, its id in a `<b>` after it. */
  variant?: 'default' | 'title';
  children: React.ReactNode;
}

export function DataDetailsPanelHeading({ className, variant = 'default', children }: DataDetailsPanelHeadingProps) {
  const title = variant === 'title';

  return (
    <Txt
      as="h3"
      variant={title ? 'subheading' : undefined}
      tone={title ? 'ink' : 'muted'}
      className={cn('flex gap-2 [&>b]:text-caption [&>b]:text-muted-foreground', title && 'items-center', className)}
    >
      {children}
    </Txt>
  );
}
