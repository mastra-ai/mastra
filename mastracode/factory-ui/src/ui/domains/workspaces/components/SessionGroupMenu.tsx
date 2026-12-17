import { SessionGroupMenu as SharedSessionGroupMenu } from '@mastra/playground-ui/domains/factory';

import type { SessionGroupBy, SessionGroupHeading } from '../services/sessionGroups';
import { SESSION_GROUP_MENU_OPTIONS } from './sessionPropertyOptions';

/** The shared group menu, offering Factory's group-by choices. */
export function SessionGroupMenu(props: {
  groupBy: SessionGroupBy;
  onGroupByChange: (groupBy: SessionGroupBy) => void;
  groups: readonly SessionGroupHeading[];
  hiddenKeys: readonly string[];
  onVisibilityChange: (key: string, visible: boolean) => void;
  onOrderChange: (keys: string[]) => void;
}) {
  return <SharedSessionGroupMenu {...props} options={SESSION_GROUP_MENU_OPTIONS} />;
}
