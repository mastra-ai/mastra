import type { ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

/**
 * Renders markup that never changes once, so CodeMirror widgets and suggestion rows, which are plain DOM, can
 * clone it instead of each mounting a React root. Undefined when React was mid-render and couldn't flush it, so
 * an empty result is never cached.
 */
export function renderOnce(node: ReactNode) {
  const container = document.createElement('div');
  flushSync(() => createRoot(container).render(node));
  return container.hasChildNodes() ? container : undefined;
}
