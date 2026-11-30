import * as React from 'react';

import type { RuleGroup } from '../types';
import type { RuleBuilderProps } from './types';
import type { useRuleMove } from './use-rule-move';

/** Where focus goes after a change: a selector inside the builder. */
export type PendingFocus = {
  selector: string;
  /** A menu closing moves focus itself, so the menu takes this instead of the builder. */
  viaMenu?: boolean;
  /** Only when the element that had focus is gone, as after an undo. */
  ifLost?: boolean;
};

export type CommitOptions = {
  focus?: PendingFocus;
  /** Changes with the same key in a row are one undo step, such as the keystrokes typed into one value. */
  coalesce?: string;
};

export type RuleTreeContextValue = {
  root: RuleGroup;
  schema: RuleBuilderProps['schema'];
  maxDepth: number;
  commit: (next: RuleGroup, options?: CommitOptions) => void;
  /** For a menu's `finalFocus`: the element a menu action asked for, else the menu's own default. */
  takeMenuFocus: () => HTMLElement | true;
  move: ReturnType<typeof useRuleMove>;
};

export const RuleTreeContext = React.createContext<RuleTreeContextValue | undefined>(undefined);

export function useRuleTree(): RuleTreeContextValue {
  const context = React.useContext(RuleTreeContext);
  if (!context) throw new Error('Rule builder parts must render inside RuleBuilder.');
  return context;
}

export const fieldOf = (id: string) => `[data-rule-row="${id}"] [aria-label="Field"]`;
export const gripOf = (id: string) => `[data-rule-row="${id}"] [data-rule-grip]`;
export const ACTION_ADD_FIRST = '[data-rule-action="add-first"]';
export const ACTION_UNDO = '[data-rule-action="undo"]';
export const ACTION_REDO = '[data-rule-action="redo"]';
