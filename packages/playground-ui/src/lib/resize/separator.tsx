import { Separator } from 'react-resizable-panels';
import type { SeparatorProps } from 'react-resizable-panels';
import { SeparatorGrip } from './separator-grip';
import { cn } from '@/lib/utils';

export type PanelSeparatorProps = Omit<SeparatorProps, 'children'> & {
  variant?: 'line' | 'pill';
};

export const PanelSeparator = ({ variant = 'line', className, ...props }: PanelSeparatorProps) => {
  return (
    <Separator
      {...props}
      className={cn(
        'group/separator relative z-10 w-0 bg-transparent',
        'focus:outline-hidden focus-visible:outline-hidden',
        className,
      )}
    >
      <SeparatorGrip variant={variant} />
    </Separator>
  );
};
