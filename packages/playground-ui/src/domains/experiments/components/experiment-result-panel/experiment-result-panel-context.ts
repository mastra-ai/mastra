import type { DatasetExperimentResult } from '@mastra/client-js';
import { createContext, useContext } from 'react';

/**
 * Structural subset of `DatasetExperimentResult` the panel renders. Review-queue
 * items satisfy it too, so the same parts serve experiments and review flows.
 */
export type ExperimentResultPanelResult = Pick<DatasetExperimentResult, 'id' | 'itemId' | 'input' | 'output'> &
  Partial<
    Pick<
      DatasetExperimentResult,
      'targetType' | 'createdAt' | 'startedAt' | 'completedAt' | 'status' | 'groundTruth' | 'toolMockReport' | 'traceId'
    >
  > & {
    error?: unknown;
    tags?: string[] | null;
  };

export type ExperimentResultPanelContextValue = {
  result: ExperimentResultPanelResult;
  onClose: () => void;
};

export const ExperimentResultPanelContext = createContext<ExperimentResultPanelContextValue | undefined>(undefined);

/** The result the panel shows and how to close it, for the panel's parts and the host's own. */
export function useExperimentResultPanel(): ExperimentResultPanelContextValue {
  const context = useContext(ExperimentResultPanelContext);
  if (!context) throw new Error('ExperimentResultPanel parts must be rendered inside <ExperimentResultPanel>.');
  return context;
}
