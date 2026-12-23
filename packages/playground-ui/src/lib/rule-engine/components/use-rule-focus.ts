import * as React from 'react';

import type { PendingFocus } from './rule-tree-context';

/**
 * Places focus after an edit renders: on the row or control the edit asked for, so keyboard focus never falls back to
 * the page when the element that had it goes away. A menu that is closing places focus itself through `takeMenuFocus`.
 */
export function useRuleFocus() {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const pending = React.useRef<PendingFocus | undefined>(undefined);

  // Focus lives outside React's state, so it is synced after the edit commits to the DOM.
  React.useLayoutEffect(() => {
    const focus = pending.current;
    const container = containerRef.current;
    if (!focus || focus.viaMenu || !container) return;
    pending.current = undefined;
    if (focus.ifLost && container.contains(document.activeElement)) return;
    container.querySelector<HTMLElement>(focus.selector)?.focus();
  });

  return {
    containerRef,
    requestFocus: (focus: PendingFocus | undefined) => {
      pending.current = focus;
    },
    takeMenuFocus: (): HTMLElement | true => {
      const focus = pending.current;
      if (!focus?.viaMenu) return true;
      pending.current = undefined;
      return containerRef.current?.querySelector<HTMLElement>(focus.selector) ?? true;
    },
  };
}
