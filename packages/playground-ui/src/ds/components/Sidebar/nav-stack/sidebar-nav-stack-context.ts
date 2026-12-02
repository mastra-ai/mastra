import React from 'react';
import type { ViewPathsStore } from './sidebar-nav-stack-paths';

export type SidebarNavStackContextValue = {
  activeValue: string;
  rootValue: string;
  closeView: (returnFocusRef?: React.RefObject<HTMLElement | null>) => void;
  viewPaths: ViewPathsStore;
};

export const SidebarNavStackContext = React.createContext<SidebarNavStackContextValue | undefined>(undefined);

/** The value of the stack page a link sits in: the root's or a view's. */
export const SidebarNavStackPageContext = React.createContext<string | undefined>(undefined);

export function useSidebarNavStack() {
  const context = React.useContext(SidebarNavStackContext);
  if (!context) throw new Error('Sidebar.NavStack components must be used within Sidebar.NavStack.');
  return context;
}

const noSubscription = () => () => {};
const noVersion = () => 0;

/** Whether a link leads into another view of its nav stack, from the paths the views declare. */
export function useLinkOpensView(url: string | undefined) {
  const stack = React.useContext(SidebarNavStackContext);
  const page = React.useContext(SidebarNavStackPageContext);
  const store = stack?.viewPaths;
  React.useSyncExternalStore(store?.subscribe ?? noSubscription, store?.getVersion ?? noVersion, noVersion);
  return Boolean(url && store && page !== undefined && store.viewFor(url, page));
}
