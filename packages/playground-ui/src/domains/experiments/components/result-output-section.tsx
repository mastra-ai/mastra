import type { ReactNode } from 'react';
import { formatPayload } from '../utils/format-payload';
import { getMissingTextNotice, getResultErrorMessage, getResultOutputText } from '../utils/result-output';
import type { ResultOutputSource } from '../utils/result-output';
import { ComparisonPayload } from './comparison/comparison-payload';
import { ComparisonSection } from './comparison/comparison-section';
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
            <CopyButton content={errorMessage} label="error" variant="ghost" />
          </>
        }
        expanded={expanded}
        onExpandedChange={onExpandedChange}
      >
        <div className="p-3">
          <Txt tone="muted" wrap="anywhere">
            {errorMessage}
          </Txt>
        </div>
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
          <CopyButton content={formatPayload(result.output)} label="output" variant="ghost" />
        </>
      }
      expanded={expanded}
      onExpandedChange={onExpandedChange}
    >
      {missingTextNotice ? (
        <div className="p-3">
          <Txt tone="muted" wrap="anywhere">
            {missingTextNotice}
          </Txt>
        </div>
      ) : (
        <ComparisonPayload value={getResultOutputText(result) ?? result.output} />
      )}
    </ComparisonSection>
  );
}
