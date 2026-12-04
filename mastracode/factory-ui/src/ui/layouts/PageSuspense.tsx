import { lazy, Suspense, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';

/**
 * A page's place while its code loads: announced, and otherwise empty. The frame around it (the shell, a session's
 * panels) is already on screen, and the page brings its own skeletons once its code arrives, so nothing here could
 * match what it draws.
 */
export function PageLoader() {
  return <div role="status" aria-label="Loading page" className="min-h-0 flex-1" />;
}

/** A full-screen page (sign-in, onboarding) while its code or its check loads: the page's background, announced. */
export function ScreenLoader({ label = 'Loading page' }: { label?: string }) {
  return <div role="status" aria-label={label} className="bg-background min-h-dvh" />;
}

export type LazyPageComponent = ComponentType & { preload: () => Promise<unknown> };

/**
 * A page loaded on first visit. Navigations run in a transition, which keeps a
 * boundary already showing a page instead of its loader; each call returns its
 * own component, so opening the page mounts a fresh boundary that shows it.
 * `preload` fetches the page ahead of a visit, which then renders without the loader.
 */
export function lazyPage(load: () => Promise<ComponentType>, fallback: ReactNode = <PageLoader />): LazyPageComponent {
  let loading: Promise<{ default: ComponentType }> | undefined;
  let loaded: ComponentType | undefined;
  const preload = () =>
    (loading ??= load().then(
      Page => {
        loaded = Page;
        return { default: Page };
      },
      (error: unknown) => {
        loading = undefined;
        throw error;
      },
    ));
  const LazyLoaded = lazy(preload);

  function LazyPage() {
    // Fixed per mount, so a page that finishes loading is never swapped (and remounted).
    const [Page] = useState<ComponentType>(() => loaded ?? LazyLoaded);
    return (
      <Suspense fallback={fallback}>
        <Page />
      </Suspense>
    );
  }
  LazyPage.preload = preload;
  return LazyPage;
}
