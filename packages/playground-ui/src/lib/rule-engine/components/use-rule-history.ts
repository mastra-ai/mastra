import * as React from 'react';

import type { RuleGroup } from '../types';

const HISTORY_LIMIT = 100;

type Snapshot = RuleGroup | undefined;

const isTextEntry = (target: EventTarget) =>
  target instanceof HTMLTextAreaElement ||
  (target instanceof HTMLInputElement && !['checkbox', 'radio', 'button'].includes(target.type));

/**
 * The history step a key press asks for: Cmd or Ctrl+Z undoes; Shift+Cmd or Ctrl+Z, or Ctrl+Y, redoes. A text field
 * keeps the browser's own undo for what is typed in it, and a key pressed mid-composition (an IME) is still text.
 * Keys from an open popup are left alone.
 */
export function historyShortcut(event: React.KeyboardEvent): 'undo' | 'redo' | undefined {
  if (event.nativeEvent.isComposing || event.altKey || !(event.metaKey || event.ctrlKey)) return undefined;
  // Select and menu popups render in a portal, so their keys reach the builder through React but not through the DOM.
  // Undoing behind an open popup would change the rule it is editing.
  if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return undefined;
  if (isTextEntry(event.target)) return undefined;
  const key = event.key.toLowerCase();
  if (key === 'z') return event.shiftKey ? 'redo' : 'undo';
  if (key === 'y' && event.ctrlKey && !event.metaKey) return 'redo';
  return undefined;
}

/** Undo and redo over the rule's past values, for a rule its owner keeps and changes through `onChange`. */
export function useRuleHistory(ruleGroup: Snapshot, onChange: (next: Snapshot) => void) {
  const [history, setHistory] = React.useState<{ past: Snapshot[]; future: Snapshot[] }>({ past: [], future: [] });
  const coalesceKey = React.useRef<string | undefined>(undefined);

  return {
    canUndo: history.past.length > 0,
    canRedo: history.future.length > 0,
    /** Records the change, merged into the previous step when both carry the same `coalesce` key. */
    record: (next: RuleGroup, coalesce?: string) => {
      const merge = coalesce !== undefined && coalesce === coalesceKey.current;
      coalesceKey.current = coalesce;
      if (!merge) setHistory(({ past }) => ({ past: [...past, ruleGroup].slice(-HISTORY_LIMIT), future: [] }));
      onChange(next);
    },
    undo: () => {
      if (history.past.length === 0) return;
      coalesceKey.current = undefined;
      setHistory({ past: history.past.slice(0, -1), future: [ruleGroup, ...history.future] });
      onChange(history.past[history.past.length - 1]);
    },
    redo: () => {
      const [next, ...rest] = history.future;
      if (history.future.length === 0) return;
      coalesceKey.current = undefined;
      setHistory({ past: [...history.past, ruleGroup], future: rest });
      onChange(next);
    },
  };
}
