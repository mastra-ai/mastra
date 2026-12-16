import type { PromptBlockVersionTriggerProps } from './prompt-block-version-combobox';
import { Combobox } from '@/ds/components/Combobox';

/** The version menu when the versions failed to load. */
export function PromptBlockVersionComboboxError(trigger: PromptBlockVersionTriggerProps) {
  return <Combobox {...trigger} aria-label="Version" options={[]} placeholder="Versions unavailable" disabled />;
}
