'use client';

import { formatPayload } from '../../utils/format-payload';
import { ComparisonPayload } from '../comparison/comparison-payload';
import { ComparisonSection } from '../comparison/comparison-section';
import { ResultOutputSection } from '../result-output-section';
import { ResultToolCallsSection } from '../result-tool-calls-section';
import { ToolMockReportSection } from '../tool-mock-report-section';
import { useExperimentResultPanel } from './experiment-result-panel-context';
import { CopyButton } from '@/ds/components/CopyButton';

/** What the run was given and what it produced: input, ground truth, output (or error), tool calls and tool mocks. */
export function ExperimentResultPanelPayloads() {
  const { result } = useExperimentResultPanel();
  return (
    <>
      <ComparisonSection
        title="Input"
        framed
        actions={<CopyButton content={formatPayload(result.input)} label="input" variant="ghost" />}
      >
        <ComparisonPayload value={result.input} />
      </ComparisonSection>

      {result.groundTruth != null && (
        <ComparisonSection
          title="Ground Truth"
          framed
          actions={<CopyButton content={formatPayload(result.groundTruth)} label="ground truth" variant="ghost" />}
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
