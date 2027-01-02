import { Fragment, useState } from 'react';
import type { ReactNode } from 'react';

import { SESSION_GROUP_INCREMENT, SESSION_ROW_WINDOW } from './session-nav-item';
import type { SessionGroup, SessionGroupIcon } from './session-nav-item';
import { Sidebar } from '@/ds/components/Sidebar';
import { IconChatBubble7 } from '@/ds/icons/central/IconChatBubble7';
import { IconCircleDashed } from '@/ds/icons/central/IconCircleDashed';
import { IconKanbanView } from '@/ds/icons/central/IconKanbanView';
import { IconPullRequest } from '@/ds/icons/central/IconPullRequest';
import { IconRobot } from '@/ds/icons/central/IconRobot';
import { IconUser } from '@/ds/icons/central/IconUser';

type ToggleName = 'more' | 'less';

const GROUP_ICONS: Record<SessionGroupIcon, ReactNode> = {
  board: <IconKanbanView />,
  review: <IconPullRequest />,
  user: <IconChatBubble7 />,
  slack: <IconChatBubble7 />,
  discord: <IconChatBubble7 />,
  status: <IconCircleDashed />,
  owner: <IconUser />,
  agent: <IconRobot />,
  all: null,
};

export function SessionGroupList<Row>({
  group,
  showHeader,
  rowKey,
  renderRow,
  onShowMore,
  onShowLess,
  window = SESSION_ROW_WINDOW,
  windowMax = Number.POSITIVE_INFINITY,
  increment = SESSION_GROUP_INCREMENT,
}: {
  group: SessionGroup<Row>;
  showHeader: boolean;
  rowKey: (row: Row) => string;
  renderRow: (row: Row) => ReactNode;
  onShowMore: () => void;
  onShowLess: () => void;
  /** Rows shown before "Show more". */
  window?: number;
  /** Most rows a group can show. */
  windowMax?: number;
  /** Rows each "Show more" adds. */
  increment?: number;
}) {
  const [handOff, setHandOff] = useState<{ to: ToggleName; fromRowCount: number }>();
  const openBelowFold = group.openIndex !== undefined && group.openIndex >= window;
  const remainingCount = Math.min(group.total, windowMax) - group.rows.length;
  const collapsibleCount = group.rows.length - Math.min(group.total, window + Number(openBelowFold));

  // The pressed toggle unmounts once the answer leaves it nothing to count, so hand focus to the one that remains.
  const focusOnAnswer = (name: ToggleName) => (toggle: HTMLButtonElement | null) => {
    if (!toggle || handOff?.to !== name || handOff.fromRowCount === group.rows.length) return;
    toggle.focus();
    setHandOff(undefined);
  };

  const showMore = () => {
    if (remainingCount <= increment) setHandOff({ to: 'less', fromRowCount: group.rows.length });
    onShowMore();
  };

  const showLess = () => {
    setHandOff({ to: 'more', fromRowCount: group.rows.length });
    onShowLess();
  };

  return (
    <section className="flex flex-col gap-1" aria-label={`${group.label} sessions`}>
      {showHeader && (
        <Sidebar.NavHeader className="mt-0" icon={GROUP_ICONS[group.icon]}>
          {group.label}
        </Sidebar.NavHeader>
      )}
      <Sidebar.NavList>
        {group.rows.map(row => (
          <Fragment key={rowKey(row)}>{renderRow(row)}</Fragment>
        ))}
      </Sidebar.NavList>
      <div className="flex items-center gap-3">
        <Sidebar.NavShowMore
          ref={focusOnAnswer('more')}
          foldedCount={Math.min(remainingCount, increment)}
          expanded={false}
          onExpandedChange={showMore}
          aria-expanded={undefined}
        />
        <Sidebar.NavShowMore
          ref={focusOnAnswer('less')}
          foldedCount={collapsibleCount}
          expanded
          onExpandedChange={showLess}
          aria-expanded={undefined}
        />
      </div>
    </section>
  );
}
