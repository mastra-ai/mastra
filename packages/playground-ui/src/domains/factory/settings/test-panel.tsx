import type { InstalledBoardInfo, IntakeTestResponse } from '@mastra/client-js';

import { IntakeTestPanel } from '../index';
import { TestResult } from './test-result';

export interface TestPanelProps {
  boardId: string;
  /** A GitHub/Linear URL, or a work item id (from "Why?" on routing's Not routed list). */
  subject: string;
  /** Where the saved rules put the item. */
  result: IntakeTestResponse;
  /** The project's boards, from the catalog; a phase on a board it doesn't list shows by its key. */
  boards: readonly InstalledBoardInfo[];
  /** The pencil on a rule: the parent opens `?rule=<id>&test=<subject>`. */
  onEditRule: (routeId: string) => void;
  onClose: () => void;
}

/** "Where would this go?" for one item: which board takes it and what every rule answered. Nothing is filed. */
function TestPanelRoot({ boardId, subject, result, boards, onEditRule, onClose }: TestPanelProps) {
  return (
    <IntakeTestPanel
      subject={subject}
      error={undefined}
      result={close => (
        <TestResult result={result} boards={boards} boardId={boardId} close={close} onEditRule={onEditRule} />
      )}
      onClose={onClose}
    />
  );
}

/** The test panel while the test runs; a blank subject says there is nothing to test. */
function TestPanelSkeleton({ subject, onClose }: { subject: string; onClose: () => void }) {
  return <IntakeTestPanel subject={subject} error={undefined} result={undefined} onClose={onClose} />;
}

export interface TestPanelErrorProps {
  subject: string;
  /** Why the test failed. */
  error: Error;
  onClose: () => void;
}

/** The test panel when the test failed. */
function TestPanelError({ subject, error, onClose }: TestPanelErrorProps) {
  return <IntakeTestPanel subject={subject} error={error.message} result={undefined} onClose={onClose} />;
}

export const TestPanel = Object.assign(TestPanelRoot, {
  Skeleton: TestPanelSkeleton,
  Error: TestPanelError,
});
