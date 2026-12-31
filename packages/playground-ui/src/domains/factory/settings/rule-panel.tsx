import type { InstalledBoardInfo, IntakeRouteListResponse } from '@mastra/client-js';

import { RulePanelMessage, SidePanel } from '../index';
import type { CanvasFocus } from './canvas-focus';
import { RuleEditor } from './rule-editor';
import type { RuleSurroundings, RuleTrials } from './rule-editor';
import { useRuleWrites } from './use-rule-writes';
import type { RuleWriter } from './use-rule-writes';

export interface RulePanelProps extends RuleTrials {
  boardId: string;
  /** A saved rule, of this board or another; or a new one, with what the canvas picked for it. */
  focus: { rule: string } | { newRule: { on?: string; into?: string; board?: string } };
  /** The test the rule was opened from, to go back to. */
  backTo?: string;
  /** The project's rules, in order. */
  rules: IntakeRouteListResponse;
  /** The project's boards, from the catalog. */
  boards: readonly InstalledBoardInfo[];
  /** What the panel shows around the rule; each part is optional. */
  surroundings: RuleSurroundings;
  /** Sends the rule's writes; see `useIntakeRouteWriter` in `@mastra/react`. */
  onWrite: RuleWriter;
  onFocus: (focus: CanvasFocus) => void;
  onClose: () => void;
}

/** One rule in the side panel: what it listens for, which items it takes, where it sends them, and where it stands. */
function RulePanelRoot({
  boardId,
  focus,
  backTo,
  rules,
  boards,
  surroundings,
  onWrite,
  onPreview,
  onRetest,
  onFocus,
  onClose,
}: RulePanelProps) {
  // Shared by every control of the rule. Both parents key the panel by its rule, so a new rule's move above a
  // catch-all can still be running when the panel switches to the saved rule: the new panel's writes don't wait for it.
  const writes = useRuleWrites(rules.intakeRoutes, onWrite);

  const ruleId = 'rule' in focus ? focus.rule : undefined;
  const seed = 'newRule' in focus ? focus.newRule : undefined;
  const rule = ruleId === undefined ? undefined : rules.intakeRoutes.find(candidate => candidate.id === ruleId);
  const board = boards.find(candidate => candidate.id === (rule?.target.boardKey ?? seed?.board ?? boardId));

  if (ruleId !== undefined && !rule) return <RulePanelMessage text="This rule no longer exists." onClose={onClose} />;
  if (!board) return <RulePanelMessage text="That board is no longer installed." onClose={onClose} />;

  return (
    <SidePanel label={rule ? rule.name : 'New rule'}>
      <RuleEditor
        key={ruleId ?? `new:${board.id}:${seed?.on ?? ''}:${seed?.into ?? ''}`}
        board={board}
        boards={boards}
        rules={rules.intakeRoutes}
        canEdit={rules.canEdit}
        rule={rule}
        seed={seed}
        backTo={backTo}
        surroundings={surroundings}
        trials={{ onPreview, onRetest }}
        writes={writes}
        onFocus={onFocus}
        onClose={onClose}
      />
    </SidePanel>
  );
}

/** The rule panel while the rules and the boards load. */
function RulePanelSkeleton({ onClose }: { onClose: () => void }) {
  return <RulePanelMessage text="Loading the rule…" onClose={onClose} />;
}

export interface RulePanelErrorProps {
  /** Why the rules or the boards didn't load. */
  error: Error;
  onClose: () => void;
}

/** The rule panel when the rules or the boards didn't load. */
function RulePanelError({ error, onClose }: RulePanelErrorProps) {
  return <RulePanelMessage text={error.message} error onClose={onClose} />;
}

export const RulePanel = Object.assign(RulePanelRoot, {
  Skeleton: RulePanelSkeleton,
  Error: RulePanelError,
});
