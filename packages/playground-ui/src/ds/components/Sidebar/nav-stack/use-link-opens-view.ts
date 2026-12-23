import React from 'react';
import { SidebarNavStackContext, SidebarNavStackPageContext } from './sidebar-nav-stack-context';

/** Whether a link leads into another view of its nav stack, by the stack's `viewForUrl`. */
export function useLinkOpensView(url: string | undefined) {
  const stack = React.useContext(SidebarNavStackContext);
  const page = React.useContext(SidebarNavStackPageContext);
  if (!url || !stack?.viewForUrl || page === undefined) return false;

  const target = stack.viewForUrl(url.replace(/[?#].*$/, ''));
  if (target === undefined) return false;
  return target !== page && target !== stack.rootValue;
}
