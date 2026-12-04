import { Fragment } from 'react';
import type { ReactNode } from 'react';

import type { CanvasFocus } from './canvas-focus';

/** The rule a side panel edits: a saved rule, or a new one seeded from where it was opened. */
export interface RuleFocusTarget {
  focus: { rule: string } | { newRule: { on?: string; into?: string; board?: string } };
  /** The test the rule was opened from: the panel retests it after a save. */
  backTo?: string;
}

/** The item a side panel tests against the rules. */
export interface TestFocusTarget {
  subject: string;
  /** Opens a rule the test reached, keeping the test to come back to. */
  onEditRule: (routeId: string) => void;
}

export interface CanvasFocusPanelProps {
  focus: CanvasFocus;
  onFocus: (focus: CanvasFocus) => void;
  /** The rule panel for a saved or new rule: `RulePanel`, or its skeleton or error while the rules aren't there. */
  rule: (target: RuleFocusTarget) => ReactNode;
  /** The test panel for an item: `TestPanel`, or its skeleton or error while the test runs or fails. */
  test: (target: TestFocusTarget) => ReactNode;
}

/**
 * The side panel for what a board's settings or routing focuses: a rule, a new rule, or an item tested against the
 * rules. Each focus gets its own panel, so a panel's unsaved edits never carry over to the next rule or test.
 */
export function CanvasFocusPanel({ focus, onFocus, rule, test }: CanvasFocusPanelProps) {
  if ('rule' in focus) {
    return <Fragment key={`rule:${focus.rule}`}>{rule({ focus: { rule: focus.rule }, backTo: focus.test })}</Fragment>;
  }
  if ('newRule' in focus) {
    const { on, into, board } = focus.newRule;
    return <Fragment key={`new:${on ?? ''}:${into ?? ''}:${board ?? ''}`}>{rule({ focus })}</Fragment>;
  }
  return (
    <Fragment key={`test:${focus.test}`}>
      {test({ subject: focus.test, onEditRule: routeId => onFocus({ rule: routeId, test: focus.test }) })}
    </Fragment>
  );
}
