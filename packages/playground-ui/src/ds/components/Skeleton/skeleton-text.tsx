import type { CSSProperties } from 'react';
import { Skeleton } from './skeleton';
import { textStyle } from '@/ds/primitives/text';
import { TextRoles } from '@/ds/tokens';
import type { TextRole } from '@/ds/tokens';
import { cn } from '@/lib/utils';

const textRoles: ReadonlySet<string> = new Set(TextRoles);
const isTextRole = (line: string): line is TextRole => textRoles.has(line);

export type SkeletonTextProps = {
  /**
   * Type role of the text it stands in for (e.g. `body-sm`, `caption`), which sets the line's height.
   * A class string (`text-label min-h-5`) still works for call sites that set the line's type and
   * height themselves; prefer a role.
   */
  line?: TextRole | (string & {});
  /** Size of the bar itself, e.g. `h-3.5 w-24`. */
  className?: string;
  /** Styles for the bar itself, for a size worked out at render. */
  style?: CSSProperties;
  /** Classes for the line box around the bar. */
  lineClassName?: string;
};

/**
 * A skeleton bar inside a line of text: the line takes the real text's height, the bar sits
 * centred in it, so nothing moves when the text arrives.
 */
export function SkeletonText({ line = 'body-sm', className, style, lineClassName }: SkeletonTextProps) {
  return (
    <span className={cn('flex items-center', isTextRole(line) ? textStyle({ variant: line }) : line, lineClassName)}>
      <span aria-hidden>{'​'}</span>
      <Skeleton className={cn('h-3.5', className)} style={style} />
    </span>
  );
}
