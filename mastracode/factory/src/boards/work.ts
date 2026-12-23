import { CREATE_CHANGE_REQUEST_TOOL, DEFAULT_BOARD_ID, HAND_OFF_CHANGE_REQUEST_TOOL } from '@internal/factory-contract';
import { ICON_HUES } from '@internal/icons';
import { REVIEW_EXIT_OUTCOMES } from '../review-verdict.js';
import { compileBoardDefinition } from './define-board.js';
import type { BoardPhaseDefinition } from './define-board.js';

/** The review phase's exit tool: its published verdict reports the phase's outcome. */
export const REVIEW_CHANGE_REQUEST_TOOL = 'source_control_review_change_request';

/**
 * A change request tracked on its own card never attaches to this one, so Review refuses the card and
 * the builder reports no outcome, leaving it in Building: the goal counts that hand-off as done rather
 * than looping on it.
 */
export const OWN_CARD_HAND_OFF =
  'Also done, with no outcome reported and the card left in Building, when the change request was opened but is ' +
  "tracked on its own card and the builder's latest message posts its link and says a person should confirm it " +
  'is reviewed there.';

/**
 * The goal Building pursues. The goal judge sees only this text and the latest messages, so it
 * spells out when the build is done and when it waits for a person.
 */
export const BUILD_OBJECTIVE =
  'Build the plan approved in Planning for this work item. Done when every step of that plan is implemented on ' +
  "the work branch; the plan's verification gates (the tests, typecheck and lint it names, else the narrowest " +
  'relevant ones) were run on the final head and passed; the branch is pushed; and the builder reported its ' +
  'outcome with factory_report_outcome (review after opening the change request, or replan if the plan proved ' +
  "wrong); the builder's latest message names the outcome and the pushed head. Factory moves the card once the " +
  'run ends. ' +
  OWN_CARD_HAND_OFF +
  ' Continue while any of that is missing. Waiting only when the agent asked a person a question it cannot ' +
  'answer from the repository.';

export type WorkBoardPhase = 'intake' | 'planning' | 'execute' | 'pr-review' | 'done' | 'canceled';

export const workBoard = compileBoardDefinition<'work', Record<WorkBoardPhase, BoardPhaseDefinition<WorkBoardPhase>>>({
  id: DEFAULT_BOARD_ID,
  name: 'Work',
  initialPhase: 'intake',
  phases: {
    intake: {
      name: 'Intake',
      kind: 'resting',
      icon: { name: 'circle-arrow' },
      // Never straight to Building: a plan comes first. Review takes a pull request's own card;
      // Done is where a completed source closes it. New projects' Work has no Triage; projects
      // stored before keep theirs (workSeedWithTriage).
      nextPhases: ['planning', 'pr-review', 'done', 'canceled'],
    },
    planning: {
      name: 'Planning',
      kind: 'working',
      icon: { name: 'progress-quarter', hue: ICON_HUES.cyan },
      // Planning and Building share one session, so the builder keeps the plan's context.
      runner: { skill: 'factory-plan', context: 'work' },
      nextPhases: ['execute', 'intake', 'done', 'canceled'],
      // The card stays in Planning until submit_plan comes back approved; that reports `advance`,
      // and Factory moves the card to Building once the run ends. A rejected plan keeps the card
      // here while the agent revises it.
      exitTool: { id: 'submit_plan', autoApprove: false, approved: 'advance' },
      outcomes: [
        { key: 'advance', label: 'Plan approved', to: 'execute' },
        { key: 'rest', label: 'Needs a person before planning can go on', to: 'intake' },
        { key: 'done', label: 'Already done; nothing to build', to: 'done' },
        { key: 'cancel', label: 'Not worth doing', to: 'canceled' },
      ],
    },
    execute: {
      name: 'Building',
      kind: 'working',
      icon: { name: 'progress-half', hue: ICON_HUES.blue },
      runner: { skill: 'factory-build', context: 'work', goal: { objective: BUILD_OBJECTIVE, maxRuns: 20 } },
      // Review once the builder opened the change request; Planning again when the build shows
      // the plan was wrong.
      nextPhases: ['pr-review', 'planning', 'done', 'canceled'],
      // Work has no self-review phase, so the builder opens the change request itself. It ends the
      // phase by handing off: opening the change request, or, back from review, commenting on it with
      // what changed. Either way the card goes to Review.
      tools: [CREATE_CHANGE_REQUEST_TOOL, HAND_OFF_CHANGE_REQUEST_TOOL],
      outcomes: [
        { key: 'review', label: 'Change request opened for review', to: 'pr-review' },
        { key: 'replan', label: 'The plan proved wrong', to: 'planning' },
        { key: 'done', label: 'Nothing left to change', to: 'done' },
        { key: 'cancel', label: 'Not worth doing', to: 'canceled' },
      ],
    },
    'pr-review': {
      // Keyed `pr-review`: projects stored before Work dropped its self-review phase hold a
      // `review` phase for it, and the retired Review board's cards read as `pr-review`.
      name: 'Review',
      // A card's pull request is reviewed here by the independent reviewer, in its own
      // review seat on the pull request's branch. Work has no self-review phase; a board that
      // wants one adds a review-context phase that opens the change request with
      // source_control_create_change_request as its exit tool, instead of Building.
      kind: 'working',
      icon: { name: 'merge-request', hue: ICON_HUES.green },
      runner: { skill: 'factory-review', context: 'review' },
      // Only the reviewer approves or asks for reviewers, so the builder can't approve its own
      // change request. Diff comments and threads stay open: the builder answers review feedback.
      tools: [REVIEW_CHANGE_REQUEST_TOOL, 'source_control_request_reviewers'],
      // The published review ends the phase with its verdict: approval keeps the card here;
      // requested changes send an authoring card back to Building only when Factory opened the pull
      // request, and otherwise keep it here for its author (a pull request's own card follows its
      // pull request).
      exitTool: REVIEW_CHANGE_REQUEST_TOOL,
      outcomes: [
        { key: REVIEW_EXIT_OUTCOMES.approve, label: 'Approved', to: 'pr-review' },
        { key: REVIEW_EXIT_OUTCOMES.requestChanges, label: 'Changes requested', to: 'execute' },
        { key: REVIEW_EXIT_OUTCOMES.authorChanges, label: 'Changes requested from the author', to: 'pr-review' },
      ],
      // Merged, closed, or set aside in Intake. An issue card can go back to its builder for a
      // fix; a pull request's own card never reaches the builder's lanes (workPullRequestCardRejection).
      nextPhases: ['intake', 'planning', 'execute', 'done', 'canceled'],
    },
    done: {
      name: 'Done',
      kind: 'terminal',
      icon: { name: 'circle-check', hue: ICON_HUES.purple },
      // A review request on a finished pull request reopens its review.
      nextPhases: ['pr-review'],
    },
    canceled: {
      name: 'Canceled',
      kind: 'terminal',
      icon: { name: 'circle-x', hue: ICON_HUES.red },
      // Revived into Intake; a pull request closed without merging and then reopened goes back to Review.
      nextPhases: ['intake', 'pr-review'],
    },
  },
});
