import type { ReactNode } from 'react';
import type { ModelPickerProps } from '@/domains/llm/model-picker';
import type { ModelPickerNotice, ModelPickerProvider, ModelPickerValue } from '@/domains/llm/model-picker-types';

/**
 * The model a chat runs on, as the composer's picker shows it. The host app owns the data (which providers and
 * models, what the agent runs on, what a pick does); the composer owns how it looks.
 */
export interface AgentChatModel extends Pick<ModelPickerProps, 'reset' | 'unavailableReason'> {
  /** Providers in display order. A provider's `notice` says what stops its models from running. */
  providers: ModelPickerProvider[];
  value?: ModelPickerValue;
  onValueChange: (value: ModelPickerValue) => void;
  /** The agent's own model, marked "Default" in the list. */
  defaultModel?: ModelPickerValue;
  /** While the providers load, the composer holds the picker's place. */
  loading?: boolean;
  /** An admin fixed the model: the composer shows this label instead of the picker. */
  lockedLabel?: string;
  /** Under the composer, above the picked provider's notice: e.g. a model an admin no longer allows. */
  warning?: ReactNode;
  /**
   * What stops the picked model's provider from running, such as a missing key: under the composer. The host passes
   * it even when the provider isn't in `providers`, e.g. an admin's policy hides it.
   */
  notice?: ModelPickerNotice;
}
