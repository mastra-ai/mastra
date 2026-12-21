import type { HTMLAttributes } from 'react';

import { textTones } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

const sizes = {
  caption: 'text-caption',
  label: 'text-label',
};

export type InlineCodeProps = HTMLAttributes<HTMLElement> & {
  /** Sets its own size where it stands outside running text, as a value in a row. Inherits the text's size otherwise. */
  size?: keyof typeof sizes;
  /** Sets its own ink. Inherits the text's ink otherwise. */
  tone?: keyof typeof textTones;
};

export const InlineCode = ({ className, size, tone, ...props }: InlineCodeProps) => (
  <code
    className={cn(
      'rounded-sm bg-fill box-decoration-clone px-1 py-0.5 font-mono wrap-break-word',
      size && sizes[size],
      tone && textTones[tone],
      className,
    )}
    {...props}
  />
);
