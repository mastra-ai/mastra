import { Txt } from '@/ds/components/Txt';
import type { TextStyleProps } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

export type TextAndIconProps = {
  children: React.ReactNode;
  className?: string;
  /** The text style. `caption` by default; `column` matches a column header. */
  variant?: TextStyleProps['variant'];
  /** The ink. `muted` by default; `ink` when the pair is the value itself. */
  tone?: TextStyleProps['tone'];
};

export function TextAndIcon({ children, className, variant = 'caption', tone = 'muted' }: TextAndIconProps) {
  return (
    <Txt
      as="span"
      variant={variant}
      tone={tone}
      className={cn(
        'inline-flex items-center gap-1',
        '[&>svg]:size-icon-sm [&>svg]:shrink-0 [&>svg]:opacity-50',
        className,
      )}
    >
      {children}
    </Txt>
  );
}
