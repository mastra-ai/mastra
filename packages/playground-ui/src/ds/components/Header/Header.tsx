import React from 'react';

import { Txt } from '../Txt';
import { cn } from '@/lib/utils';

export interface HeaderProps {
  children?: React.ReactNode;
  border?: boolean;
  className?: string;
}

export interface HeaderRootProps extends HeaderProps {
  /** Clips what overflows the bar (a long breadcrumb) instead of letting it spill past the header's edges. */
  clip?: boolean;
  /** `subgrid` lays the header's parts on the columns of the grid around it, with no side padding: for a header
   * whose title and actions line up with tracks outside it. Defaults to `row`, a padded flex row. */
  layout?: 'row' | 'subgrid';
}

export const Header = ({ children, border = true, clip = false, layout = 'row', className }: HeaderRootProps) => {
  return (
    <header
      className={cn(
        'z-50 h-header-default w-full items-center gap-2 bg-transparent',
        layout === 'subgrid' ? 'grid grid-cols-subgrid' : 'flex px-2',
        clip && 'overflow-hidden',
        {
          // Layout headers share the same edge color as their surrounding surface.
          'border-b border-surface-rim': border,
        },
        className,
      )}
    >
      {children}
    </header>
  );
};

export const HeaderTitle = ({ children }: HeaderProps) => {
  return (
    <Txt as="h1" variant="body" tone="ink" className="flex items-center gap-2">
      {children}
    </Txt>
  );
};

export const HeaderAction = ({ children }: HeaderProps) => {
  return <div className="ml-auto flex items-center gap-3">{children}</div>;
};

export const HeaderGroup = ({ children }: HeaderProps) => {
  return <div className="flex items-center gap-2">{children}</div>;
};
