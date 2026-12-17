import type { BoardPhasesRequest, InstalledBoardInfo } from '@mastra/client-js';
import { useState } from 'react';

import { boardLoop } from '../card';
import type { BoardHost } from './board-content-types';
import { boardPersonIdentity, withPeopleUnfolded } from './board-people';
import type { PersonIdentity } from './board-people';
import { boardPhasesRequest, deeperPhaseWindow } from './board-phases-request';
import { useBoardView } from './use-board-view';
import type { BoardView } from './use-board-view';
import { useDebouncedValue } from '@/hooks/use-debounced-value';

const NO_WINDOWS: Readonly<Record<string, number>> = {};

/** What a board asks the server for, from its URL and what the person picked; reads nothing itself. */
export interface BoardRequest {
  view: BoardView;
  personId: PersonIdentity;
  /** The card a link names, to show however deep its phase holds it. */
  targetItemId: string | undefined;
  /** The view the board reads now, with each deepened phase's window. */
  phases: BoardPhasesRequest;
  /**
   * Lists `stage` deeper than the `listed` cards it shows: `phases` asks for it from the next render.
   * False when the phase already asks that deep, so no new read follows.
   */
  deepen: (stage: string, listed: number) => boolean;
}

/**
 * The board's request: the view its URL and saved views name, its search once typing pauses, and how
 * deep each phase was listed. The host reads `phases` with the data hook and hands the answer to `BoardContent`.
 */
export function useBoardRequest({
  factoryProjectId,
  definition,
  viewer,
}: {
  factoryProjectId: string;
  definition: InstalledBoardInfo;
  viewer: BoardHost['viewer'];
}): BoardRequest {
  const currentUserId = viewer?.userId;
  const personId = boardPersonIdentity(currentUserId, viewer?.githubLogin);
  const reviewsPullRequests = boardLoop(definition)?.pullRequestReview !== undefined;
  const view = useBoardView({ factoryProjectId, kind: definition.id, reviewsPullRequests, currentUserId, personId });
  const targetItemId = view.searchParams.get('item') || undefined;
  // The server is asked once typing pauses. Clearing the box goes back to the empty search at once.
  const settledSearch = useDebouncedValue(view.search, 150);
  const request = boardPhasesRequest({
    board: definition.id,
    sort: view.sort,
    search: view.search.trim() === '' ? '' : settledSearch,
    filters: withPeopleUnfolded(view.filters, personId),
    windows: NO_WINDOWS,
    item: targetItemId,
  });
  // How deep each phase was scrolled is forgotten when the view changes: its phases start over.
  const viewKey = JSON.stringify([request.sort, request.q, request.filters]);
  const [deepened, setDeepened] = useState({ viewKey, windows: NO_WINDOWS });
  const windows = deepened.viewKey === viewKey ? deepened.windows : NO_WINDOWS;
  return {
    view,
    personId,
    targetItemId,
    phases: { ...request, windows },
    deepen: (stage, listed) => {
      const window = deeperPhaseWindow(listed);
      if (windows[stage] === window) return false;
      // From the windows as they stand: two ends coming into view together both list deeper.
      setDeepened(current => ({
        viewKey,
        windows: { ...(current.viewKey === viewKey ? current.windows : NO_WINDOWS), [stage]: window },
      }));
      return true;
    },
  };
}
