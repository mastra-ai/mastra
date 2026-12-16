import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { BoardViewControls as SharedBoardViewControls } from '../board';
import type { BoardFilterSources, FactoryBoardFilterField } from './board-filter-fields';

import { boardFilterFields } from './board-filter-fields';
import { withBoardFilterValues } from './board-filters';
import type { BoardFilterFieldId } from './board-filters';
import type { BoardParticipant } from './board-people';
import { BOARD_SORT_LABELS, boardSortOptions, DEFAULT_BOARD_SORT } from './board-sort';
import type { BoardSort } from './board-sort';
import type { BoardView } from './use-board-view';
import { IconFilterAsc } from '@/ds/icons/central/IconFilterAsc';
import { IconFilterDesc } from '@/ds/icons/central/IconFilterDesc';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { IconUserEdit } from '@/ds/icons/central/IconUserEdit';

const SORT_ICONS: Record<BoardSort, LucideIcon> = {
  recent: IconHistory,
  'recent-mine': IconUserEdit,
  'created-newest': IconFilterDesc,
  'created-oldest': IconFilterAsc,
};

function boardPropertiesMenuProps(view: BoardView, fields: readonly FactoryBoardFilterField[], currentUserId?: string) {
  return {
    view,
    fields,
    sortLabels: BOARD_SORT_LABELS,
    defaultSort: DEFAULT_BOARD_SORT,
    sortOptions: boardSortOptions(currentUserId).map(option => {
      const Icon = SORT_ICONS[option.value];
      return { ...option, icon: <Icon aria-hidden /> };
    }),
    onFilterChange: (fieldId: BoardFilterFieldId, values: string[]) =>
      view.setFilters(withBoardFilterValues(view.filters, fieldId, values)),
  };
}

export function FactoryBoardViewControls({
  reviewsPullRequests,
  view,
  participants,
  availableLabels,
  currentUserId,
  filterSources,
  aside,
}: {
  reviewsPullRequests: boolean;
  view: BoardView;
  participants: readonly BoardParticipant[];
  availableLabels: readonly string[];
  currentUserId?: string;
  filterSources: BoardFilterSources;
  aside?: ReactNode;
}) {
  const { connectedSources, linearProjects } = filterSources;
  const fields = boardFilterFields({
    reviewsPullRequests,
    filters: view.filters,
    participants,
    availableLabels,
    connectedSources,
    linearProjects,
    currentUserId,
  });

  return <SharedBoardViewControls {...boardPropertiesMenuProps(view, fields, currentUserId)} aside={aside} />;
}
