import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { TabsContext } from './tabs-context';
import type { TabsLayout } from './tabs-context';
import './tabs.css';
import { cn } from '@/lib/utils';

const layoutClassNames: Record<TabsLayout, string> = {
  scroll: 'overflow-y-auto',
  // The list keeps its height; the open panel takes the rest and scrolls inside it.
  fill: 'grid grid-rows-[auto_minmax(0,1fr)]',
  flow: '',
};

export type TabsRootProps<T extends string> = Omit<
  ComponentProps<'div'>,
  'children' | 'defaultValue' | 'value' | 'onChange'
> & {
  children: ReactNode;
  defaultTab: T;
  value?: T;
  onValueChange?: (value: T) => void;
  appearance?: 'default' | 'contained';
  frame?: 'inset';
  /**
   * How default tabs take their height. `scroll` (default): the root scrolls once its content outgrows it.
   * `fill`: the tab list sits over the open panel, which takes the rest of the root's height and scrolls on
   * its own. `flow`: tabs and panels grow with their content and nothing in them scrolls or clips, for tabs
   * in a page or column that scrolls as a whole (sticky content, focus rings and popups stay whole).
   */
  layout?: TabsLayout;
  className?: string;
};

export const Tabs = <T extends string>({
  children,
  defaultTab,
  value,
  onValueChange,
  appearance = 'default',
  frame = 'inset',
  layout = 'scroll',
  className,
  ...props
}: TabsRootProps<T>) => {
  const [uncontrolledValue, setUncontrolledValue] = useState(defaultTab);
  const selectedValue = value ?? uncontrolledValue;
  const select = (next: T) => {
    setUncontrolledValue(next);
    onValueChange?.(next);
  };
  return (
    <TabsContext.Provider value={{ appearance, layout, value: selectedValue, select }}>
      <BaseTabs.Root
        defaultValue={defaultTab}
        value={selectedValue}
        onValueChange={select}
        data-slot="tabs"
        data-appearance={appearance}
        data-frame={frame}
        className={cn('group/tabs', appearance === 'default' ? layoutClassNames[layout] : 'w-full min-w-0', className)}
        {...props}
      >
        {children}
      </BaseTabs.Root>
    </TabsContext.Provider>
  );
};
