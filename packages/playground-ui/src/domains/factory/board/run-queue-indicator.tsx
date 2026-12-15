import type { InstalledBoardInfo, RunQueueResponse } from '@mastra/client-js';
import { useBoardNavigation } from './board-navigation';
import { relativeTime } from './relative-time';
import { RunQueueMenu } from './run-queue-menu';
import type { RunQueueMenuRun } from './run-queue-menu';

type QueueRun = RunQueueResponse['claimed'][number];
type QueuedRun = RunQueueResponse['queued'][number];

function runLabel(run: QueueRun): string {
  if (run.lane === 'interactive') return 'Reply from a person';
  if (run.skillName) return run.skillName;
  // A host running the phase's agent on its own runtime.
  if (run.source === 'kickoff') return 'Agent run';
  if (run.type === 'sendMessage') return 'Message to the session';
  if (run.type === 'signalActivity') return 'Pull request activity';
  return 'Prompt run';
}

function slotLines(slots: RunQueueResponse['slots']): string[] {
  if (!slots) return [];
  return [
    `${slots.inUse} of ${slots.cap} run slots in use on this server`,
    `${slots.interactive.inUse} of ${slots.interactive.cap} reply slots in use on this server`,
  ];
}

/**
 * The board's runs, going and waiting, from the project-wide counts, each linked to its card
 * through the host's board navigation. A host that reports its run slots adds them as detail.
 */
export function RunQueueIndicator({
  boards,
  queue,
}: {
  /** The catalog's boards, naming the phase each card waits or runs in. */
  boards: readonly InstalledBoardInfo[];
  queue: RunQueueResponse;
}) {
  const { LinkComponent, boardCardHref } = useBoardNavigation();

  const phaseName = (board: string | null, phase: string | null) => {
    const found = boards.find(definition => definition.id === board)?.phases.find(entry => entry.id === phase);
    return found?.name ?? found?.title ?? phase;
  };
  const toRun = (run: QueueRun): RunQueueMenuRun => {
    const card = run.workItem;
    return {
      id: run.id,
      title: card?.title ?? 'Card no longer on the board',
      details: [card?.key, runLabel(run), phaseName(card?.board ?? null, card?.phase ?? null)].filter(
        (detail): detail is string => Boolean(detail),
      ),
      href: card?.board ? boardCardHref(card.board, card.id) : undefined,
    };
  };
  const toQueuedRun = (run: QueuedRun): RunQueueMenuRun => ({
    ...toRun(run),
    position: run.position,
    queuedSince: { dateTime: run.queuedSince, label: relativeTime(run.queuedSince) },
  });

  return (
    <RunQueueMenu
      runningCount={queue.running}
      queuedCount={queue.queuedCount}
      running={queue.claimed.map(toRun)}
      replies={queue.queued.filter(run => run.lane === 'interactive').map(toQueuedRun)}
      automated={queue.queued.filter(run => run.lane !== 'interactive').map(toQueuedRun)}
      slotLines={slotLines(queue.slots)}
      LinkComponent={LinkComponent}
    />
  );
}
