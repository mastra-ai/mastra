import { SESSION_ROW_WINDOW, SESSION_ROW_WINDOW_MAX } from '@internal/factory-contract';
import { SessionGroupList as SharedSessionGroupList } from '@mastra/playground-ui/domains/factory';
import type { ReactNode } from 'react';

import { SESSION_GROUP_INCREMENT } from '../services/sessionGroups';
import type { SessionGroup } from '../services/sessionGroups';
import type { SessionListRow } from '../services/sessionRows';

/** The shared group list, paged by the windows Factory's session rows endpoint serves. */
export function SessionGroupList(props: {
  group: SessionGroup;
  showHeader: boolean;
  renderRow: (row: SessionListRow) => ReactNode;
  onShowMore: () => void;
  onShowLess: () => void;
}) {
  return (
    <SharedSessionGroupList
      {...props}
      rowKey={row => row.session.sessionId}
      window={SESSION_ROW_WINDOW}
      windowMax={SESSION_ROW_WINDOW_MAX}
      increment={SESSION_GROUP_INCREMENT}
    />
  );
}
