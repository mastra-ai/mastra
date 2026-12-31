import type { LucideIcon } from 'lucide-react';

import type { BoardLayout } from './board-layout';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';
import { IconListBullets } from '@/ds/icons/central/IconListBullets';

export const BOARD_LAYOUT_ICONS: Record<BoardLayout, LucideIcon> = { list: IconListBullets, board: IconKanbanView };
