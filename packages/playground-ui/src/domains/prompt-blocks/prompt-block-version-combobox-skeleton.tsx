import type { PromptBlockVersionTriggerProps } from './prompt-block-version-trigger-props';
import { Combobox } from '@/ds/components/Combobox';

/** The version menu while the versions load. */
export function PromptBlockVersionComboboxSkeleton(trigger: PromptBlockVersionTriggerProps) {
  return <Combobox {...trigger} aria-label="Version" options={[]} placeholder="Loading versions…" disabled />;
}
