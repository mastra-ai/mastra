import type { ReactNode } from 'react';
import { formatPayload } from '../utils/format-payload';
import {
  getMissingTextNotice,
  getResultErrorMessage,
  getResultOutputText,
  getResultToolCalls,
} from '../utils/result-output';
import type { ResultOutputSource } from '../utils/result-output';
import { ComparisonPayload } from './comparison/comparison-payload';
import { ComparisonSection } from './comparison/comparison-section';
import { SpanPayloadToolCalls } from '@/domains/traces/components/span-payload/span-payload-primitives';
import { CopyButton } from '@/ds/components/CopyButton';
import { Txt } from '@/ds/components/Txt';

export interface ResultOutputSectionProps {
  result: ResultOutputSource;
  /** Rendered before the copy button, e.g. a trace link. */
  actions?: ReactNode;
  /** Controls the expansion from outside, so the outputs of a comparison row expand together. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
}

/** What a run produced: its error when it failed, else its output (agent text as markdown, anything else as JSON). */
export function ResultOutputSection({ result, actions, expanded, onExpandedChange }: ResultOutputSectionProps) {
  const errorMessage = typeof result.error === 'string' && result.error ? result.error : getResultErrorMessage(result);
  if (errorMessage) {
    return (
      <ComparisonSection
        title="Error"
        tone="negative"
        framed
        actions={
          <>
            {actions}
            <CopyButton content={errorMessage} variant="ghost" />
          </>
        }
        expanded={expanded}
        onExpandedChange={onExpandedChange}
      >
        <Txt tone="muted" className="p-3 break-words">
          {errorMessage}
        </Txt>
      </ComparisonSection>
    );
  }

  const missingTextNotice = getMissingTextNotice(result);
  return (
    <ComparisonSection
      title="Output"
      framed
      actions={
        <>
          {actions}
          <CopyButton content={formatPayload(result.output)} variant="ghost" />
        </>
      }
      expanded={expanded}
      onExpandedChange={onExpandedChange}
    >
      {missingTextNotice ? (
        <Txt tone="muted" className="p-3 break-words">
          {missingTextNotice}
        </Txt>
      ) : (
        <ComparisonPayload value={getResultOutputText(result) ?? result.output} />
      )}
    </ComparisonSection>
  );
}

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
