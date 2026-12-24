import { ICON_HUES } from '@internal/icons';
import { compileBoardDefinition } from './define-board.js';

/**
 * The retired Review board, served only to projects that still use it (see
 * `readReviewBoardInUse`). The default intake routes send new pull requests to Work; one lands
 * here only through a route of the project's own that targets `review`.
 */
export const reviewBoard = compileBoardDefinition({
  id: 'review',
  name: 'Review',
  initialPhase: 'intake',
  phases: {
    intake: {
      name: 'Intake',
      kind: 'resting',
      icon: { name: 'circle-arrow' },
      nextPhases: ['review', 'done', 'canceled'],
    },
    review: {
      name: 'Reviewing',
      kind: 'working',
      icon: { name: 'merge-request', hue: ICON_HUES.green },
      runner: { context: 'review', skill: 'factory-review' },
      outcomes: [
        { key: 'approve', label: 'Approved', to: 'review' },
        { key: 'request-changes', label: 'Changes requested', to: 'review' },
      ],
      nextPhases: ['intake', 'done', 'canceled'],
    },
    done: {
      name: 'Done',
      kind: 'terminal',
      icon: { name: 'circle-check', hue: ICON_HUES.purple },
      nextPhases: ['review'],
    },
    canceled: {
      name: 'Canceled',
      kind: 'terminal',
      icon: { name: 'circle-x', hue: ICON_HUES.red },
      nextPhases: ['review'],
    },
  },
});
