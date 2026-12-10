import { createComponent, createMemo, ErrorBoundary } from 'solid-js';
import type { JSX } from 'solid-js';

/**
 * Renders `render` inside an error boundary that shows nothing on failure. Without it a failing
 * view reaches the host's plugin boundary, which reports a crash in the middle of the user's
 * session (packages/tui/src/plugin/api.tsx in OpenCode).
 */
export function guarded(label: string, render: () => JSX.Element): JSX.Element {
  return createComponent(ErrorBoundary, {
    fallback: (error: unknown) => {
      console.error(`[mastra-om] ${label} failed`, error);
      return undefined;
    },
    get children() {
      return render();
    },
  });
}

/** Renders a lazily loaded component, hiding Solid's empty-string placeholder while it loads. */
export function lazyNode<Props extends object>(
  component: (props: Props) => JSX.Element,
  props: Props,
): JSX.Element {
  const view = createComponent(component, props);
  return createMemo(() => {
    const node = typeof view === 'function' ? (view as () => JSX.Element)() : view;
    // OpenTUI boxes cannot hold bare text nodes.
    return node === '' ? undefined : node;
  }) as unknown as JSX.Element;
}
