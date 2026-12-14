import type { ResultOutputSource } from '../utils/result-output';
import { getResultToolCalls } from '../utils/result-output';
import { ComparisonSection } from './comparison/comparison-section';
import { SpanPayloadToolCalls } from '@/domains/traces/components/span-payload/span-payload-primitives';

/** The tools an agent run called, each with its result. Renders nothing when it called none. */
export function ResultToolCallsSection({ result }: { result: ResultOutputSource }) {
  const toolCalls = getResultToolCalls(result);
  if (toolCalls.length === 0) return null;
  return (
    <ComparisonSection title={`Tool calls (${toolCalls.length})`}>
      <SpanPayloadToolCalls toolCalls={toolCalls} />
    </ComparisonSection>
  );
}
