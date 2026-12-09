import { Tabs as BaseTabs } from '@base-ui/react/tabs';
import { useContext, useEffect, useState } from 'react';
import { TabsContext } from './tabs-context';
import { focusRing } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

export type TabContentProps = {
  children: React.ReactNode;
  value: string;
  /** Gives the panel's height to its content (a scroll region, a code block) instead of starting 12px under the list. */
  flush?: boolean;
  keepMounted?: boolean;
  className?: string;
};

export const TabContent = ({ children, value, flush = false, keepMounted = false, className }: TabContentProps) => {
  const tabs = useContext(TabsContext);
  const selected = tabs?.value === value;
  // In flowing tabs the page scrolls, so a panel is no scroll box and clips nothing.
  const flows = tabs?.appearance === 'default' && tabs.layout === 'flow';
  const [visited, setVisited] = useState(selected);
  useEffect(() => {
    if (keepMounted && selected) setVisited(true);
  }, [keepMounted, selected]);
  return (
    <BaseTabs.Panel
      value={value}
      keepMounted={keepMounted}
      data-slot="tabs-content"
      data-flush={flush || undefined}
      className={cn(
        'grid ring-offset-background',
        !flows && 'overflow-y-auto',
        // Flush panels give the row to their content (scroll region, code block) instead of padding it.
        // Others start 12px under the tab list and end with their content: the space after the tabs
        // belongs to whatever holds them (a card's padding, a stack's gap).
        flush ? 'h-full min-h-0' : 'pt-3',
        focusRing,
        className,
      )}
    >
      <div data-slot="tabs-content-body" className="contents">
        {!keepMounted || selected || visited ? children : null}
      </div>
    </BaseTabs.Panel>
  );
};
