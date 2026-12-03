import { useIntakeRuleFocus, useIntakeTestFocus } from '@mastra/react/hooks/factory';
import { RulePanel, TestPanel } from '@mastra/playground-ui/domains/factory';
import type { CanvasFocus } from '@mastra/playground-ui/domains/factory';

/**
 * The side panel for what a board's settings or routing focuses: a rule, a new rule, or an item tested against the
 * rules. Reads what each panel draws and picks its loading, failed or loaded part.
 */
export function BoardSettingsFocusPanel({
  factoryId,
  boardId,
  focus,
  onFocus,
  onClose,
}: {
  factoryId: string;
  boardId: string;
  focus: CanvasFocus;
  onFocus: (focus: CanvasFocus) => void;
  onClose: () => void;
}) {
  if ('rule' in focus) {
    return (
      <RuleFocusPanel
        key={focus.rule}
        factoryId={factoryId}
        boardId={boardId}
        focus={{ rule: focus.rule }}
        backTo={focus.test}
        onFocus={onFocus}
        onClose={onClose}
      />
    );
  }
  if ('newRule' in focus) {
    const { on, into, board } = focus.newRule;
    return (
      <RuleFocusPanel
        key={`new:${on ?? ''}:${into ?? ''}:${board ?? ''}`}
        factoryId={factoryId}
        boardId={boardId}
        focus={focus}
        onFocus={onFocus}
        onClose={onClose}
      />
    );
  }
  return (
    <TestFocusPanel
      key={focus.test}
      factoryId={factoryId}
      boardId={boardId}
      subject={focus.test}
      onEditRule={rule => onFocus({ rule, test: focus.test })}
      onClose={onClose}
    />
  );
}

function RuleFocusPanel({
  factoryId,
  boardId,
  focus,
  backTo,
  onFocus,
  onClose,
}: {
  factoryId: string;
  boardId: string;
  focus: { rule: string } | { newRule: { on?: string; into?: string; board?: string } };
  backTo?: string;
  onFocus: (focus: CanvasFocus) => void;
  onClose: () => void;
}) {
  const rule = useIntakeRuleFocus(factoryId, backTo);

  if (rule.status === 'error') return <RulePanel.Error error={rule.error} onClose={onClose} />;
  if (rule.status === 'pending') return <RulePanel.Skeleton onClose={onClose} />;
  return (
    <RulePanel
      boardId={boardId}
      focus={focus}
      backTo={backTo}
      {...rule.data}
      {...rule.actions}
      onFocus={onFocus}
      onClose={onClose}
    />
  );
}

function TestFocusPanel({
  factoryId,
  boardId,
  subject,
  onEditRule,
  onClose,
}: {
  factoryId: string;
  boardId: string;
  subject: string;
  onEditRule: (routeId: string) => void;
  onClose: () => void;
}) {
  const test = useIntakeTestFocus(factoryId, subject);

  if (test.status === 'error') return <TestPanel.Error subject={subject} error={test.error} onClose={onClose} />;
  if (test.status === 'pending') return <TestPanel.Skeleton subject={subject} onClose={onClose} />;
  return <TestPanel boardId={boardId} subject={subject} {...test.data} onEditRule={onEditRule} onClose={onClose} />;
}
