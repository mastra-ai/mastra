import { Children, Fragment, isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { TracePanelSideView } from './trace-panel-side-view';
import type { TracePanelSideViewProps } from './trace-panel-side-view';

function isSideView(node: ReactNode): node is ReactElement<TracePanelSideViewProps> {
  return isValidElement(node) && node.type === TracePanelSideView;
}

function isFragment(node: ReactNode): node is ReactElement<{ children?: ReactNode }> {
  return isValidElement(node) && node.type === Fragment;
}

/** The `TracePanel.SideView` elements among the column's children, in order, looking through fragments. */
export function collectSideViews(children: ReactNode): ReactElement<TracePanelSideViewProps>[] {
  return Children.toArray(children).flatMap(child => {
    if (isSideView(child)) return [child];
    if (isFragment(child)) return collectSideViews(child.props.children);
    return [];
  });
}
