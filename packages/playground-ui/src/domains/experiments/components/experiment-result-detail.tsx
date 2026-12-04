'use client';

import type { ClientScoreRowData } from '@mastra/client-js';
import type { ReactNode } from 'react';
import { useExperimentResultDetailState } from '../hooks/use-experiment-result-detail-state';
import type { ExperimentResultDetailState } from '../hooks/use-experiment-result-detail-state';
import { ExperimentScorePanel } from './experiment-score-panel';

/** What the result panel needs from the stack: the open score, and how to open a score or a trace. */
export interface ExperimentResultDetailControls {
  featuredScoreId: string | null;
  /** Opens the score next to the result, or closes it when it is the open one. */
  onScoreClick: (scoreId: string) => void;
  /** Opens a trace in the host's trace panel; undefined when the host renders none. */
  showTrace?: (traceId: string) => void;
}

export interface ExperimentResultDetailProps {
  /** The scores of the open result; one opens in a drawer next to it. */
  scores?: ClientScoreRowData[];
  /** The open result: the open score and trace reset when it changes. */
  resultId?: string;
  /**
   * Renders the trace of `state.featuredTraceId`, after the score panel so it stacks on top.
   * Omit it and nothing offers a trace.
   */
  tracePanel?: (state: ExperimentResultDetailState) => ReactNode;
  /** The `ExperimentResultPanel` the host composes, given the stack's controls. */
  children: (controls: ExperimentResultDetailControls) => ReactNode;
}

/**
 * The "result + score + trace" stack of an experiment item, so the score and trace interactions behave the same
 * wherever a result is reviewed. The host composes the result panel; the score and trace panels are sibling
 * drawers stacked on top.
 */
export function ExperimentResultDetail({ scores, resultId, tracePanel, children }: ExperimentResultDetailProps) {
  const state = useExperimentResultDetailState(scores, resultId);
  const { setFeaturedTraceId, setFeaturedSpanId, featuredScoreId, setFeaturedScoreId, featuredScore } = state;

  const onScoreClick = (scoreId: string) => {
    setFeaturedScoreId(prev => (scoreId === prev ? null : scoreId));
    setFeaturedTraceId(null);
    setFeaturedSpanId(undefined);
  };

  const showTrace = (traceId: string) => {
    setFeaturedTraceId(traceId);
    setFeaturedSpanId(undefined);
    setFeaturedScoreId(null);
  };

  const scoreIndex = featuredScoreId && scores ? scores.findIndex(s => s.id === featuredScoreId) : -1;
  const previousScore = scoreIndex > 0 ? scores?.[scoreIndex - 1] : undefined;
  const nextScore = scoreIndex >= 0 ? scores?.[scoreIndex + 1] : undefined;
  const scoreTraceId = featuredScore?.traceId;

  return (
    <>
      {children({ featuredScoreId, onScoreClick, showTrace: tracePanel ? showTrace : undefined })}

      <ExperimentScorePanel
        score={featuredScore ?? undefined}
        onNext={nextScore ? () => setFeaturedScoreId(nextScore.id) : undefined}
        onPrevious={previousScore ? () => setFeaturedScoreId(previousScore.id) : undefined}
        onClose={() => setFeaturedScoreId(null)}
        onShowTrace={tracePanel && scoreTraceId ? () => showTrace(scoreTraceId) : undefined}
      />

      {tracePanel?.(state)}
    </>
  );
}
