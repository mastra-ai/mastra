import type * as React from 'react';

import type { RuleGroup } from '../types';
import { createDefaultRule } from '../utils';

import { RuleBuilderEmpty } from './rule-builder-empty';
import { RuleGroupView } from './rule-group-view';
import { HistoryButtons } from './rule-history-buttons';
import { MAX_RULE_DEPTH } from './rule-tree';
import { ACTION_REDO, ACTION_UNDO, RuleTreeContext, fieldOf, gripOf } from './rule-tree-context';
import type { RuleTreeContextValue } from './rule-tree-context';
import type { RuleBuilderProps } from './types';
import { useRuleFocus } from './use-rule-focus';
import { historyShortcut, useRuleHistory } from './use-rule-history';
import { useRuleMove } from './use-rule-move';
import { cn } from '@/lib/utils';

type RuleBuilderBodyProps = {
  ruleGroup: RuleGroup | undefined;
  tree: Omit<RuleTreeContextValue, 'root'>;
  history: React.ReactNode;
  /** The empty state shows Undo and Redo only once there is something to undo or redo. */
  hasHistory: boolean;
};

function RuleBuilderBody({ ruleGroup, tree, history, hasHistory }: RuleBuilderBodyProps) {
  if (!ruleGroup || ruleGroup.conditions.length === 0) {
    const addFirst = () => {
      const rule = createDefaultRule();
      tree.commit(
        { operator: ruleGroup?.operator ?? 'AND', conditions: [rule] },
        { focus: { selector: fieldOf([0]) } },
      );
    };
    return <RuleBuilderEmpty history={hasHistory ? history : undefined} onAdd={addFirst} />;
  }
  return (
    <RuleTreeContext.Provider value={{ ...tree, root: ruleGroup }}>
      <RuleGroupView group={ruleGroup} path={[]} footerEnd={history} />
    </RuleTreeContext.Provider>
  );
}

/**
 * Rule builder component for creating and managing a recursive set of rules
 * based on a JSON Schema defining available fields.
 *
 * Supports nested rule groups with AND/OR operators at each level, reordering, and undo.
 */
export const RuleBuilder: React.FC<RuleBuilderProps> = ({
  schema,
  ruleGroup,
  onChange,
  maxDepth = MAX_RULE_DEPTH,
  className,
}) => {
  // A deeper limit would let people build rules the saved format can't hold.
  const depth = Math.min(maxDepth, MAX_RULE_DEPTH);
  const focus = useRuleFocus();
  const history = useRuleHistory(ruleGroup, onChange);

  const commit: RuleTreeContextValue['commit'] = (next, options) => {
    focus.requestFocus(options?.focus);
    history.record(next, options?.coalesce);
  };
  const undo = () => {
    focus.requestFocus({ selector: ACTION_UNDO, ifLost: true });
    history.undo();
  };
  const redo = () => {
    focus.requestFocus({ selector: ACTION_REDO, ifLost: true });
    history.redo();
  };
  // A drop into another group remounts the row, so focus follows it to its new grip; otherwise it falls to the page and
  // the undo shortcut stops reaching the builder.
  const move = useRuleMove({
    root: ruleGroup,
    maxDepth: depth,
    onDrop: next => commit(next.root, { focus: { selector: gripOf(next.path) } }),
  });

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = historyShortcut(event);
    if (!step) return;
    event.preventDefault();
    if (step === 'undo') undo();
    else redo();
  };

  return (
    <div
      ref={focus.containerRef}
      data-rule-builder=""
      // The insertion lines sit above the rows; this keeps them from stacking over anything outside the builder.
      className={cn('isolate', className)}
      onKeyDown={onKeyDown}
    >
      <RuleBuilderBody
        ruleGroup={ruleGroup}
        tree={{ schema, maxDepth: depth, commit, takeMenuFocus: focus.takeMenuFocus, move }}
        history={<HistoryButtons canUndo={history.canUndo} canRedo={history.canRedo} onUndo={undo} onRedo={redo} />}
        hasHistory={history.canUndo || history.canRedo}
      />
    </div>
  );
};
