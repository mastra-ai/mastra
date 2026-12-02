'use client';

import type { ReactNode } from 'react';
import { formatPayload } from '../../utils/format-payload';
import { ComparisonPayload } from '../comparison/comparison-payload';
import { ComparisonSection, sectionStackClass } from '../comparison/comparison-section';
import { ResultOutputSection, ResultToolCallsSection } from '../result-sections';
import { ToolMockReportSection } from '../tool-mock-report-section';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { CopyButton } from '@/ds/components/CopyButton';
import { DataPanel } from '@/ds/components/DataPanel';
import { Tab, TabContent, TabList, Tabs } from '@/ds/components/Tabs';

/** The scrollable body: `Metrics`, then `Payloads`, stacked. */
export function ExperimentResultPanelContent({ children }: { children: ReactNode }) {
  return (
    <DataPanel.Content>
      <div className={sectionStackClass}>{children}</div>
    </DataPanel.Content>
  );
}

/** What the run was given and what it produced: input, ground truth, output (or error), tool calls and tool mocks. */
export function ExperimentResultPanelPayloads() {
  const { result } = useExperimentResultPanel();
  return (
    <>
      <ComparisonSection
        title="Input"
        framed
        actions={<CopyButton content={formatPayload(result.input)} variant="ghost" />}
      >
        <ComparisonPayload value={result.input} />
      </ComparisonSection>

      {result.groundTruth != null && (
        <ComparisonSection
          title="Ground Truth"
          framed
          actions={<CopyButton content={formatPayload(result.groundTruth)} variant="ghost" />}
        >
          <ComparisonPayload value={result.groundTruth} />
        </ComparisonSection>
      )}

      <ResultOutputSection result={result} />
      <ResultToolCallsSection result={result} />
      {result.toolMockReport && <ToolMockReportSection report={result.toolMockReport} />}
    </>
  );
}

export interface ExperimentResultPanelFeedbackTabsProps {
  /** The feedback on the result's trace, e.g. the host's feedback thread keyed by `traceId`. */
  feedback: (traceId: string) => ReactNode;
  /** How much feedback the trace has, shown on the tab once known. */
  feedbackCount?: number;
  /** The details tab: `ExperimentResultPanel.Content`. */
  children: ReactNode;
}

/** Splits the body into Details and Feedback tabs. A run without a trace has no feedback: only the details show. */
export function ExperimentResultPanelFeedbackTabs({
  feedback,
  feedbackCount,
  children,
}: ExperimentResultPanelFeedbackTabsProps) {
  const { result } = useExperimentResultPanel();
  if (!result.traceId) return children;
  return (
    <Tabs<'details' | 'feedback'> defaultTab="details" className="grid h-full min-h-0 grid-rows-[auto_1fr]">
      <DataPanel.Header>
        <TabList variant="pill-ghost" size="sm">
          <Tab value="details">Details</Tab>
          <Tab value="feedback">Feedback{feedbackCount != null && <> ({feedbackCount})</>}</Tab>
        </TabList>
      </DataPanel.Header>
      <TabContent value="details" flush>
        {children}
      </TabContent>
      <TabContent value="feedback" flush>
        <DataPanel.Content>{feedback(result.traceId)}</DataPanel.Content>
      </TabContent>
    </Tabs>
  );
}
