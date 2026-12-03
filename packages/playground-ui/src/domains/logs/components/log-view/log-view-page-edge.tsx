import type { ReactNode } from 'react';
import { Spinner } from '@/ds/components/Spinner';

const PREFETCH_MARGIN = '100% 0px';

function scrollParent(node: HTMLElement) {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const { overflowY } = getComputedStyle(element);
    if (overflowY === 'auto' || overflowY === 'scroll') return element;
  }
  return null;
}

export interface LogViewPageEdgeProps {
  /** `LogViewPageLoading` while the next page loads; the edge keeps its place and height either way. */
  children?: ReactNode;
  onVisible: () => void;
}

export function LogViewPageEdge({ children, onVisible }: LogViewPageEdgeProps) {
  const observe = (node: HTMLDivElement | null) => {
    if (!node) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) onVisible();
      },
      { root: scrollParent(node), rootMargin: PREFETCH_MARGIN },
    );
    observer.observe(node);
    return () => observer.disconnect();
  };

  return (
    <div ref={observe} role="status" className="col-span-full flex min-h-6 items-center justify-center px-3">
      {children}
    </div>
  );
}

export interface LogViewPageLoadingProps {
  /** Announced to assistive tech, e.g. `Loading older logs`. */
  label: string;
}

/** The spinner in the page edge while the next page loads. */
export function LogViewPageLoading({ label }: LogViewPageLoadingProps) {
  return (
    <>
      <Spinner size="sm" aria-hidden className="text-muted-foreground" />
      <span className="sr-only">{label}</span>
    </>
  );
}
