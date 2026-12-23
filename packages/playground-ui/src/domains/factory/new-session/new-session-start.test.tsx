// @vitest-environment jsdom
import type { InstalledBoardInfo, WorkItemStartersResponse } from '@mastra/client-js';
import type { FactoryActivity } from '@mastra/react/hooks/factory';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createRef } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ChatCommandsContext } from '../session/thread/chat/context/ChatCommandsContext';
import type { ChatCommandsApi } from '../session/thread/chat/context/ChatCommandsContext';
import { NewSessionStart } from './new-session-start';

afterEach(cleanup);

beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const COUNTED_AT = Date.parse('2026-12-15T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const board: InstalledBoardInfo = {
  id: 'work',
  name: 'Work',
  title: 'Work',
  initialPhase: 'backlog',
  phases: [
    {
      id: 'backlog',
      name: 'Backlog',
      title: 'Backlog',
      kind: 'resting',
      nextPhases: ['build'],
      transitions: [{ outcome: null, to: 'build' }],
    },
    { id: 'build', name: 'Build', title: 'Build', kind: 'working', nextPhases: [], transitions: [] },
  ],
};

/** What the starters route answers for a board where nothing waits, with `counted` on top. */
function counts(counted: Partial<WorkItemStartersResponse> = {}): WorkItemStartersResponse {
  return {
    failed: 0,
    changesRequested: 0,
    review: { count: 0 },
    undecided: 0,
    untriaged: 0,
    unplannedBugs: 0,
    stale: 0,
    ...counted,
  };
}

/** The composer a session's empty thread fills: what it previews and what it sends. */
function composer() {
  const commands: ChatCommandsApi = {
    composerDraft: '',
    composerPreview: undefined,
    composerInputRef: createRef<HTMLTextAreaElement>(),
    setComposerDraft: vi.fn(),
    showComposerPreview: vi.fn(),
    clearComposerPreview: vi.fn(),
    prefillComposer: vi.fn(),
    restoreComposerDraft: vi.fn(),
    submitComposer: vi.fn(),
    commands: [],
    runComposerCommand: async () => false,
  };
  const renderInThread = (ui: ReactNode) =>
    render(<ChatCommandsContext.Provider value={commands}>{ui}</ChatCommandsContext.Provider>);
  return { commands, renderInThread };
}

function activity(read: Partial<FactoryActivity> = {}): FactoryActivity {
  return {
    cardTimes: { total: 0, createdAt: [], doneAt: [] },
    runStarts: { starts: [], completeAfter: Number.NEGATIVE_INFINITY },
    runsStatus: 'success',
    live: { working: 0, waiting: 0 },
    asOf: COUNTED_AT,
    ...read,
  };
}

describe('NewSessionStart', () => {
  describe('when the board has failed runs and untriaged cards', () => {
    function renderStart() {
      const thread = composer();
      thread.renderInThread(
        <NewSessionStart
          heading="What should we ship?"
          starters={
            <NewSessionStart.Starters
              board={board}
              counts={counts({ failed: 2, untriaged: 7 })}
              countedAt={COUNTED_AT}
            />
          }
        />,
      );
      return thread.commands;
    }

    it('offers a starter for each under the heading', () => {
      renderStart();

      const start = screen.getByRole('region', { name: 'What should we ship?' });
      const starters = within(start).getAllByRole('listitem');
      expect(starters.map(item => item.textContent)).toEqual([
        expect.stringContaining('Failed runs2Debug and retry 2'),
        expect.stringContaining('Untriaged in Backlog7Triage the 5 newest'),
      ]);
    });

    it("previews a starter's prompt while it is pointed at, and sends it when chosen", () => {
      const commands = renderStart();
      const triage = screen.getByRole('button', { name: 'Triage the 5 newest' });

      fireEvent.pointerEnter(triage);
      expect(commands.showComposerPreview).toHaveBeenLastCalledWith(
        expect.stringContaining('Triage the 5 newest untriaged cards in Backlog on the Work board.'),
      );

      fireEvent.click(triage);
      expect(commands.submitComposer).toHaveBeenCalledWith(
        expect.stringContaining('Triage the 5 newest untriaged cards in Backlog on the Work board.'),
      );
    });
  });

  describe('when a review has waited since before the counts were read', () => {
    it('counts the wait in days up to the read', () => {
      composer().renderInThread(
        <NewSessionStart.Starters
          board={board}
          counts={counts({ review: { count: 1, oldestOpenedAt: new Date(COUNTED_AT - 3.5 * DAY).toISOString() } })}
          countedAt={COUNTED_AT}
        />,
      );

      expect(screen.getByRole('listitem').textContent).toContain('Longest review wait3days');
    });
  });

  describe('when nothing waits on the board', () => {
    it('offers no starters', () => {
      composer().renderInThread(<NewSessionStart.Starters board={board} counts={counts()} countedAt={COUNTED_AT} />);

      expect(screen.queryByRole('list', { name: 'Start from the board' })).toBeNull();
    });
  });
});

describe('NewSessionStart.Activity', () => {
  describe('when the project has no cards', () => {
    it('shows nothing', () => {
      const { container } = composer().renderInThread(
        <NewSessionStart.Activity period="week" onPeriodChange={() => {}} activity={activity()} />,
      );

      expect(container.innerHTML).toBe('');
    });
  });

  describe('when cards came in this week and sessions are running', () => {
    it('counts what came in, ran and shipped, and what runs now', () => {
      const hourAgo = COUNTED_AT - 60 * 60 * 1000;
      composer().renderInThread(
        <NewSessionStart.Activity
          period="week"
          onPeriodChange={() => {}}
          activity={activity({
            cardTimes: { total: 3, createdAt: [new Date(hourAgo).toISOString()], doneAt: [] },
            runStarts: { starts: [hourAgo, hourAgo - DAY], completeAfter: Number.NEGATIVE_INFINITY },
            live: { working: 2, waiting: 0 },
          })}
        />,
      );

      expect(screen.getByRole('button', { name: '1 came in, 2 agent runs, 0 shipped' })).toBeTruthy();
      expect(screen.getByText('working').textContent).toBe('2 working');
      expect(screen.queryByText('waiting on you')).toBeNull();
    });
  });
});
