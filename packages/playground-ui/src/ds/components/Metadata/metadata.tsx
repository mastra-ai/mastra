import { createContext, useContext } from 'react';
import type { ComponentProps } from 'react';
import { textTones } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

const SingleLineContext = createContext(false);

export type MetadataProps = ComponentProps<'span'> & {
  singleLine?: boolean;
  /** Where the items sit on each line. `center` under a centered title, as in an empty state. */
  align?: 'start' | 'center';
  /** Gives every digit the same width, so counts and durations hold still as they tick. */
  numeric?: boolean;
};

export function Metadata({ singleLine = false, align = 'start', numeric, className, ...props }: MetadataProps) {
  return (
    <SingleLineContext.Provider value={singleLine}>
      <span
        {...props}
        data-slot="metadata"
        className={cn(
          singleLine
            ? 'flex max-w-full min-w-0 items-center gap-x-2 overflow-hidden'
            : 'inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1',
          align === 'center' && 'justify-center',
          numeric && 'tabular-nums',
          className,
        )}
      />
    </SingleLineContext.Provider>
  );
}

export type MetadataItemProps = ComponentProps<'span'> & {
  /** Ink of the item. Left out, it takes the line's ink; `destructive` for an error or a failed state. */
  tone?: keyof typeof textTones;
};

function MetadataItem({ className, tone, ...props }: MetadataItemProps) {
  const singleLine = useContext(SingleLineContext);

  return (
    <span
      {...props}
      data-slot="metadata-item"
      className={cn(
        singleLine
          ? 'min-w-0 truncate'
          : 'inline-flex max-w-full min-w-0 items-center gap-1 wrap-anywhere whitespace-normal',
        tone && textTones[tone],
        className,
      )}
    />
  );
}

Metadata.Item = MetadataItem;
