import { createContext } from 'react';
import type { ReactNode } from 'react';

export type TabMeasurement = {
  value: string;
  label: ReactNode;
  disabled: boolean;
  width: number;
  element: HTMLElement;
  onClick?: () => void;
  onClose?: () => void;
};

/** How tabs of the default appearance take their height; see `Tabs`' `layout`. */
export type TabsLayout = 'scroll' | 'fill' | 'flow';

export const TabsContext = createContext<{
  appearance: 'default' | 'contained';
  layout?: TabsLayout;
  value: string;
  select(value: string): void;
} | null>(null);

export const TabListContext = createContext<{
  variant: 'line' | 'pill' | 'pill-ghost';
  size: 'sm' | 'md';
  hiddenValues: ReadonlySet<string>;
  register(tab: TabMeasurement): void;
  unregister(value: string): void;
} | null>(null);
