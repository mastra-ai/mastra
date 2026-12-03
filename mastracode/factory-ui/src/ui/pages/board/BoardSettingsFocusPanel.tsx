import { useIntakeRuleFocus, useIntakeTestFocus } from '@mastra/react/hooks/factory';
import { CanvasFocusPanel, RulePanel, TestPanel } from '@mastra/playground-ui/domains/factory';
import type { CanvasFocus, RuleFocusTarget, TestFocusTarget } from '@mastra/playground-ui/domains/factory';

/** The side panel for what a board's settings or routing focuses, each panel's part picked from its reads. */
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
  return (
    <CanvasFocusPanel
      focus={focus}
      onFocus={onFocus}
      rule={target => (
        <RuleFocusPanel factoryId={factoryId} boardId={boardId} target={target} onFocus={onFocus} onClose={onClose} />
      )}
      test={target => <TestFocusPanel factoryId={factoryId} boardId={boardId} target={target} onClose={onClose} />}
    />
  );
}

function RuleFocusPanel({
  factoryId,
  boardId,
  target,
  onFocus,
  onClose,
}: {
  factoryId: string;
  boardId: string;
  target: RuleFocusTarget;
  onFocus: (focus: CanvasFocus) => void;
  onClose: () => void;
}) {
  const rule = useIntakeRuleFocus(factoryId, target.backTo);

  if (rule.status === 'error') return <RulePanel.Error error={rule.error} onClose={onClose} />;
  if (rule.status === 'pending') return <RulePanel.Skeleton onClose={onClose} />;
  return (
    <RulePanel boardId={boardId} {...target} {...rule.data} {...rule.actions} onFocus={onFocus} onClose={onClose} />
  );
}

function TestFocusPanel({
  factoryId,
  boardId,
  target,
  onClose,
}: {
  factoryId: string;
  boardId: string;
  target: TestFocusTarget;
  onClose: () => void;
}) {
  const test = useIntakeTestFocus(factoryId, target.subject);

  if (test.status === 'error') return <TestPanel.Error subject={target.subject} error={test.error} onClose={onClose} />;
  if (test.status === 'pending') return <TestPanel.Skeleton subject={target.subject} onClose={onClose} />;
  return <TestPanel boardId={boardId} {...target} {...test.data} onClose={onClose} />;
}
