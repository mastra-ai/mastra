import { Children, Fragment, isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { SpanDataPanelTab } from './span-data-panel-tab';
import type { SpanDataPanelTabProps } from './span-data-panel-tab';

function isSpanTab(node: ReactNode): node is ReactElement<SpanDataPanelTabProps> {
  return isValidElement(node) && node.type === SpanDataPanelTab;
}

function isFragment(node: ReactNode): node is ReactElement<{ children?: ReactNode }> {
  return isValidElement(node) && node.type === Fragment;
}

/** The `SpanDataPanel.Tab` elements among the root's children, in order, looking through fragments. */
export function collectSpanTabs(children: ReactNode): ReactElement<SpanDataPanelTabProps>[] {
  return Children.toArray(children).flatMap(child => {
    if (isSpanTab(child)) return [child];
    if (isFragment(child)) return collectSpanTabs(child.props.children);
    return [];
  });
}
