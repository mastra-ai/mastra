import * as React from 'react';

import type { RuleGroup } from '../types';
import { pathKey } from './rule-tree';
import type { RulePath } from './rule-tree';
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

// Rows are found by position, not by object: an owner that copies the rule on every change (react-hook-form does)
// hands back new objects, and a row tied to the old one would remount and lose focus mid-typing.
export const fieldOf = (path: RulePath) => `[data-rule-row="${pathKey(path)}"] [aria-label="Field"]`;
export const gripOf = (path: RulePath) => `[data-rule-row="${pathKey(path)}"] [data-rule-grip]`;
export const ACTION_ADD_FIRST = '[data-rule-action="add-first"]';
export const ACTION_UNDO = '[data-rule-action="undo"]';
export const ACTION_REDO = '[data-rule-action="redo"]';
