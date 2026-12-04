import type { ReactNode } from 'react';
import { LogViewLoadingRows } from './log-view-loading-rows';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';

const PREFETCH_MARGIN = '100% 0px';

function scrollParent(node: HTMLElement) {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const { overflowY } = getComputedStyle(element);
    if (overflowY === 'auto' || overflowY === 'scroll') return element;
  }
  return null;
}

export interface LogViewPageEdgeProps {
  /**
   * `LogViewPageLoading` while the next page loads, `LogViewPageError` once it failed; the edge keeps its
   * place and height either way.
   */
  children?: ReactNode;
  /** Called when the edge comes into view, and again on each render while it stays in view. */
  onVisible: () => void;
  /** Called when the edge is out of view. */
  onHidden: () => void;
}

export function LogViewPageEdge({ children, onVisible, onHidden }: LogViewPageEdgeProps) {
  const observe = (node: HTMLDivElement | null) => {
    if (!node) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        if (entry.isIntersecting) onVisible();
        else onHidden();
      },
      { root: scrollParent(node), rootMargin: PREFETCH_MARGIN },
    );
    observer.observe(node);
    return () => observer.disconnect();
  };

  return (
    <div ref={observe} role="status" className="col-span-full grid min-h-6 grid-cols-subgrid items-center">
      {children}
    </div>
  );
}

export interface LogViewPageLoadingProps {
  /** Announced to assistive tech, e.g. `Loading older logs`. */
  label: string;
}

/** The page edge while the next page loads: the same loading lines as the first load. */
export function LogViewPageLoading({ label }: LogViewPageLoadingProps) {
  return (
    <>
      <span className="sr-only">{label}</span>
      <LogViewLoadingRows rows={3} />
    </>
  );
}

export interface LogViewPageErrorProps {
  /** What failed, e.g. `Couldn't load older logs`. */
  label: string;
  /** Asks for the page again. */
  onRetry: () => void;
}

/** The page edge once the next page failed. The list asks for it again from Retry, or once the edge comes back into view. */
export function LogViewPageError({ label, onRetry }: LogViewPageErrorProps) {
  return (
    <span className="col-span-full flex items-center justify-center gap-2 px-3">
      <Txt as="span" variant="body-sm" tone="muted">
        {label}
      </Txt>
      <Button size="sm" variant="ghost" onClick={onRetry}>
        Retry
      </Button>
    </span>
  );
}
