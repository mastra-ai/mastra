import type { ReactNode } from 'react';
import { PromptBlockEditSection } from './prompt-block-edit-section';

/** The Used by section around the agents, their skeleton or their error. */
export function PromptBlockEditUsedBySection({ children }: { children: ReactNode }) {
  return (
    <PromptBlockEditSection title="Used by" subtitle="Agents that reference this prompt block.">
      {children}
    </PromptBlockEditSection>
  );
}
