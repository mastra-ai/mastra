import React from 'react';
import { SidebarNavStackContext, SidebarNavStackPageContext } from './sidebar-nav-stack-context';
import { createViewPathsStore } from './sidebar-nav-stack-paths';

// A link outside any nav stack reads this empty store, so the hook keeps one shape.
const noViews = createViewPathsStore();

/** Whether a link leads into another view of its nav stack, from the paths the views declare. */
export function useLinkOpensView(url: string | undefined) {
  const store = React.useContext(SidebarNavStackContext)?.viewPaths ?? noViews;
  const page = React.useContext(SidebarNavStackPageContext);
  React.useSyncExternalStore(store.subscribe, store.getVersion, store.getVersion);
  if (!url || page === undefined) return false;
  return store.viewFor(url, page) !== undefined;
}
