import type { ReactElement, ReactNode } from 'react';

export interface ModelPickerModel {
  /**
   * Unique within its provider: `gpt-5` on a lab's own provider, `openai/gpt-5` on a router. Shown formatted by
   * `formatModelName`, e.g. `claude-opus-4-6` reads "Claude Opus 4.6". A `~` id (`~anthropic/claude-opus-latest`) is an
   * alias, listed only while it's the picked one.
   */
  id: string;
  /** Lists newest first; models without a date follow, by family and version. */
  releaseDate?: string;
  /** Due to be retired by its provider: listed only while it's the picked model or the default. */
  deprecated?: boolean;
}

/** What stops a provider's models from running, e.g. a missing key or no credits, and what to do about it. */
export interface ModelPickerNotice {
  /** A few words, e.g. "No API key". */
  message: ReactNode;
  /** A `ModelNoticeLink` after the message, e.g. "How to set it up?". Clicking it closes the picker. */
  action?: ReactNode;
}

export interface ModelPickerProvider {
  id: string;
  name: string;
  /** `false` marks the provider as missing credentials: "Needs a key" in the provider menu. */
  connected?: boolean;
  /** Set while the provider's models can't run. The picker shows it under the list and marks its trigger. */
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

/**
 * The models the picker lists before "Show all": per lab, its headline families in order, of which the newest version
 * shows. Labs list in key order. Patterns match a model's id without its lab, `.` read as `-` and any date dropped.
 */
export type ModelPickerFeatured = Readonly<Record<string, readonly RegExp[]>>;
