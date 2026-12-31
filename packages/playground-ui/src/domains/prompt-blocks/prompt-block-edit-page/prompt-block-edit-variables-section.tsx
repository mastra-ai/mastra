import type { ReactNode } from 'react';
import { PromptBlockEditSection } from './prompt-block-edit-section';
import { InlineCode } from '@/ds/components/InlineCode';

/** The Variables section around the editor or its skeleton. */
export function PromptBlockEditVariablesSection({ children }: { children: ReactNode }) {
  return (
    <PromptBlockEditSection
      title="Variables"
      subtitle={
        <>
          Define variables for this prompt block. Use{' '}
          <InlineCode size="label" tone="ink">
            {'{{variableName}}'}
          </InlineCode>{' '}
          syntax in your content.
        </>
      }
    >
      {children}
    </PromptBlockEditSection>
  );
}
