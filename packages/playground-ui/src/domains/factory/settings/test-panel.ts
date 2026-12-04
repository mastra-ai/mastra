import { TestPanelError, TestPanelRoot, TestPanelSkeleton } from './test-panel-root';

export type { TestPanelProps, TestPanelErrorProps } from './test-panel-root';

export const TestPanel = Object.assign(TestPanelRoot, {
  Skeleton: TestPanelSkeleton,
  Error: TestPanelError,
});
