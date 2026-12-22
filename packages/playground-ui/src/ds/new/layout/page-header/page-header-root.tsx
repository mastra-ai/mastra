import { Children, isValidElement } from 'react';
import type { ComponentPropsWithoutRef, ElementType, ReactNode } from 'react';

import { PageHeaderAction } from './page-header-action';
import { PageHeaderEyebrow } from './page-header-eyebrow';
import { PageHeaderIcon } from './page-header-icon';
import { PageHeaderMeta } from './page-header-meta';
import type { PageHeaderMetaProps } from './page-header-meta';
import { PageHeaderTitle } from './page-header-title';
import { titleGap } from '@/ds/primitives/stack';
import { cn } from '@/lib/utils';

export type PageHeaderRootProps = ComponentPropsWithoutRef<'header'> & {
  spacing?: 'default' | 'breathing';
};

function isSlot(child: ReactNode, type: ElementType) {
  return isValidElement(child) && child.type === type;
}

function isBesideMeta(child: ReactNode) {
  return isValidElement<PageHeaderMetaProps>(child) && child.type === PageHeaderMeta && Boolean(child.props.beside);
}

function groupSlots(items: ReactNode[]) {
  const eyebrows = items.filter(child => isSlot(child, PageHeaderEyebrow));
  const icons = items.filter(child => isSlot(child, PageHeaderIcon));
  const headline = [...items.filter(child => isSlot(child, PageHeaderTitle)), ...items.filter(isBesideMeta)];
  // Actions sit outside the title column so their height never affects title/meta/description alignment.
  const actions = items.filter(child => isSlot(child, PageHeaderAction));
  const placed = [...eyebrows, ...icons, ...headline, ...actions];
  const below = items.filter(child => !placed.includes(child));
  return { eyebrows, icons, headline, below, actions };
}

export function PageHeaderRoot({ children, className, spacing = 'default', ...props }: PageHeaderRootProps) {
  const items = Children.toArray(children);
  const { eyebrows, icons, headline, below, actions } = groupSlots(items);

  return (
    <header
      // `breathing` reserves the height of the page bar it stands in for, so the title lands where a bar would put it.
      className={cn('relative flex w-full flex-col', className, spacing === 'breathing' && 'pt-header-default')}
      data-page-header-spacing={spacing === 'breathing' ? spacing : undefined}
      {...props}
    >
      {eyebrows}
      <div className="flex w-full items-start gap-3">
        {icons}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* `py-1` centers the title on an action's height. Its lower 4px is also the gap a title keeps over
              its description, so the lines below follow it directly. */}
          {headline.length > 0 && <div className="flex min-w-0 items-start gap-3 py-1">{headline}</div>}
          {below.length > 0 && <div className={cn('flex min-w-0 flex-col', titleGap)}>{below}</div>}
        </div>
        {actions}
      </div>
    </header>
  );
}
