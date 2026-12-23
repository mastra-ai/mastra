import { textStyle } from '@/ds/primitives/text';
import type { TextStyleProps } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

export interface NoticeMessageProps extends Pick<TextStyleProps, 'lines' | 'wrap'> {
  children: React.ReactNode;
  className?: string;
}

/** `lines` and `wrap` work as on `Txt`: `lines={3}` cuts a long message after three lines, `wrap="pre"` keeps
 * the line breaks of a message written by a person or a processor. */
export function NoticeMessage({ children, lines, wrap, className }: NoticeMessageProps) {
  return <div className={cn(textStyle({ lines, wrap }), className) || undefined}>{children}</div>;
}
