'use client';

import type { ReactNode } from 'react';
import { ExperimentResultPanelContext } from './experiment-result-panel-context';
import type { ExperimentResultPanelResult } from './experiment-result-panel-context';
import { ExperimentResultPanelPendingItem } from './experiment-result-panel-pending-item';
import { DataPanel } from '@/ds/components/DataPanel';
import { Drawer, DrawerContent } from '@/ds/components/Drawer';

export interface ExperimentResultPanelProps {
  /** Keep the panel mounted and pass `undefined` to close it, so the drawer animates out. */
  result?: ExperimentResultPanelResult;
  /** Item the panel is opened for while `result` is not available yet; keeps the drawer open showing `fallback`. */
  itemId?: string;
  /** Rendered instead of the parts while `itemId` is set but `result` is missing (loading, not loaded, not found). */
  fallback?: ReactNode;
  /** Accessible dialog name. Defaults to `Experiment item <itemId>` when opened by item, else `Experiment result <id>`. */
  title?: string;
  onClose: () => void;
  /**
   * `drawer` (default) portals the panel over the app. `inline` renders it in the document flow
   * (e.g. inside the route side panel) and renders nothing while there is no `result`/`itemId`.
   */
  variant?: 'drawer' | 'inline';
  /** The parts the host composes once the result is there: `Header`, then `Content` (or `FeedbackTabs` around it). */
  children: ReactNode;
}

/** An experiment result as a drawer or an inline card. It never fetches: the host composes the parts it can serve. */
export function ExperimentResultPanelRoot({
  result,
  itemId,
  fallback,
  title,
  onClose,
  variant = 'drawer',
  children,
}: ExperimentResultPanelProps) {
  const dialogTitle = title ?? (itemId ? `Experiment item ${itemId}` : `Experiment result ${result?.id ?? ''}`);
  const content = result ? (
    <ExperimentResultPanelContext.Provider value={{ result, onClose }}>
      {children}
    </ExperimentResultPanelContext.Provider>
  ) : (
    itemId && <ExperimentResultPanelPendingItem itemId={itemId} onClose={onClose} fallback={fallback} />
  );

  if (variant === 'inline') {
    if (!content) return null;
    return <DataPanel title={dialogTitle}>{content}</DataPanel>;
  }

  return (
    <Drawer
      side="right"
      open={Boolean(result ?? itemId)}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DrawerContent aria-label={dialogTitle} showCloseButton={false} depth={1}>
        {content}
      </DrawerContent>
    </Drawer>
  );
}
