import { FactoryRequestError } from '@mastra/client-js';
import type { InstalledBoardInfo } from '@mastra/client-js';
import { useState } from 'react';

import { orderedBoards } from '../index';
import { usePendingAction } from '@/hooks/use-pending-action';

/** Why a board write was refused: the server's code, and its reasons in words. */
export interface BoardWriteRefusal {
  code: string | undefined;
  reasons: string;
}

/** A board write the canvas sends and follows: whether one is on its way, and why the last one was refused. */
export interface BoardWrite<Arg> {
  send: (arg: Arg) => void;
  running: boolean;
  refusal: BoardWriteRefusal | undefined;
}

function refusalOf(error: unknown): BoardWriteRefusal {
  if (error instanceof FactoryRequestError) return { code: error.code, reasons: error.reasons };
  return { code: undefined, reasons: error instanceof Error ? error.message : 'The board could not be saved.' };
}

/** Sends a board write through the host's callback and keeps its state: on its way, or refused and why. */
export function useBoardWrite<Arg>(write: (arg: Arg) => Promise<unknown>): BoardWrite<Arg> {
  const [refusal, setRefusal] = useState<BoardWriteRefusal>();
  const { run, isRunning } = usePendingAction(write, { onError: error => setRefusal(refusalOf(error)) });
  return {
    send: arg => {
      setRefusal(undefined);
      void run(arg);
    },
    running: isRunning,
    refusal,
  };
}

/** The board's reset and delete, each sent with the revision it was read at. */
export interface BoardActionWrites {
  reset: BoardWrite<number>;
  remove: BoardWrite<number>;
}

/**
 * The board a deleted board's page moves on to: Work, or the first board left. Undefined when no other board is left,
 * so the page goes home.
 */
export function boardAfterDelete(
  boards: readonly InstalledBoardInfo[],
  deletedBoardId: string,
): InstalledBoardInfo | undefined {
  return orderedBoards(boards).find(other => other.id !== deletedBoardId);
}
