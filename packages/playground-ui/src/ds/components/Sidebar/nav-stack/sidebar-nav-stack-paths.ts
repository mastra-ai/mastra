/** The URLs a view owns: each of `paths` and everything under it, and each of `exactPaths` alone. */
export type SidebarNavStackViewPaths = { paths: string[]; exactPaths: string[] };

export function viewOwnsUrl({ paths, exactPaths }: SidebarNavStackViewPaths, url: string) {
  const path = url.split(/[?#]/)[0] ?? url;
  return exactPaths.includes(path) || paths.some(owned => path === owned || path.startsWith(`${owned}/`));
}

/**
 * The paths each view of a nav stack owns. Views fill it as they mount and links read it, so a link learns that it
 * opens another view without being told.
 */
export function createViewPathsStore() {
  const views = new Map<string, { key: string; owned: SidebarNavStackViewPaths }>();
  const listeners = new Set<() => void>();
  let version = 0;

  function notify() {
    version += 1;
    for (const listener of listeners) listener();
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVersion: () => version,
    set(value: string, owned: SidebarNavStackViewPaths) {
      const key = JSON.stringify(owned);
      if (views.get(value)?.key === key) return;
      views.set(value, { key, owned });
      notify();
    },
    remove(value: string) {
      if (views.delete(value)) notify();
    },
    /** The view a URL leads into, unless it's the view the link already sits in. */
    viewFor(url: string, page: string) {
      for (const [value, { owned }] of views) {
        if (value !== page && viewOwnsUrl(owned, url)) return value;
      }
      return undefined;
    },
  };
}

export type ViewPathsStore = ReturnType<typeof createViewPathsStore>;
