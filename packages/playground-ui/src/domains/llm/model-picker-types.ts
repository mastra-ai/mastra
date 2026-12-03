import type { ReactElement, ReactNode } from 'react';

export interface ModelPickerModel {
  /** Unique within its provider. Shown formatted by `formatModelName`, e.g. `claude-opus-4-6` reads "Claude Opus 4.6". */
  id: string;
  /** Lists newest first; models without a date follow, by id. */
  releaseDate?: string;
}

/** What stops a provider's models from running, e.g. a missing key or no credits, and what to do about it. */
export interface ModelPickerNotice {
  /** One short sentence. Wrap variable names in `<code>`. */
  message: ReactNode;
  /** A link or button after the message, e.g. "Add credits" or "How to set it up?". Clicking it closes the picker. */
  action?: ReactNode;
}

export interface ModelPickerProvider {
  id: string;
  name: string;
  /** `false` marks the provider as missing credentials. */
  connected?: boolean;
  /** Always in the filter row, connected or not, and marked Recommended. */
  recommended?: boolean;
  /** Set while the provider's models can't run. The picker shows it and marks its trigger and filter. */
  notice?: ModelPickerNotice;
  models: ModelPickerModel[];
}

export interface ModelPickerValue {
  provider: string;
  model: string;
}

export interface ModelPickerAddProvider {
  label: string;
  render: ReactElement;
}

/** A choice listed first, above the models, e.g. "Auto". Search keeps it while the query matches its label. */
export interface ModelPickerLeadingOption {
  label: string;
  icon?: ReactNode;
  /** Checked like a picked model. */
  selected: boolean;
  onSelect: () => void;
}
