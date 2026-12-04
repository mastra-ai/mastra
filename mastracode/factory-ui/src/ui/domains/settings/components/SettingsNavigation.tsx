import { SettingsNavigation as SharedSettingsNavigation } from '@mastra/playground-ui/domains/factory';
import type { SettingsNavGroup as SharedSettingsNavGroup } from '@mastra/playground-ui/domains/factory';
import { Cable } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useMemo } from 'react';
import type { AnchorHTMLAttributes } from 'react';
import { Link, useLocation, useParams } from 'react-router';
import { useCloseSettings } from '../hooks/useCloseSettings';
import { useSettingsSection } from '../hooks/useSettingsSection';
import { SETTINGS_SECTION_LABELS, settingsSectionPath } from '../settingsSections';
import type { SettingsSection } from '../settingsSections';
import { IconBrain } from '@mastra/playground-ui/icons/central/IconBrain';
import { IconBook } from '@mastra/playground-ui/icons/central/IconBook';
import { IconBranch } from '@mastra/playground-ui/icons/central/IconBranch';
import { IconBug } from '@mastra/playground-ui/icons/central/IconBug';
import { IconBuildings } from '@mastra/playground-ui/icons/central/IconBuildings';
import { IconInboxEmpty } from '@mastra/playground-ui/icons/central/IconInboxEmpty';
import { IconMaintenance } from '@mastra/playground-ui/icons/central/IconMaintenance';
import { IconRobot } from '@mastra/playground-ui/icons/central/IconRobot';
import { IconSettingsSliderHor } from '@mastra/playground-ui/icons/central/IconSettingsSliderHor';
import { IconUser } from '@mastra/playground-ui/icons/central/IconUser';

type SettingsNavItem = {
  id: SettingsSection;
  label: string;
  icon: LucideIcon;
  searchText: string;
};

type SettingsNavGroup = {
  id: string;
  label: string;
  items: SettingsNavItem[];
};

const SETTINGS_GROUPS: SettingsNavGroup[] = [
  {
    id: 'account',
    label: 'Account',
    items: [
      {
        id: 'account',
        label: SETTINGS_SECTION_LABELS.account,
        icon: IconUser,
        searchText:
          'my account profile identity email authentication preferences general theme appearance color scheme completion sound session log out sign out user',
      },
      {
        id: 'connections',
        label: SETTINGS_SECTION_LABELS.connections,
        icon: Cable,
        searchText: 'personal organization connections connected accounts slack integrations github gitlab tokens pat',
      },
    ],
  },
  {
    id: 'agent',
    label: 'Agent',
    items: [
      {
        id: 'models',
        label: SETTINGS_SECTION_LABELS.models,
        icon: IconRobot,
        searchText:
          'models default model your models factory models routing personal factory defaults hybrid thinking level api keys providers credentials sign in oauth custom endpoints',
      },
      {
        id: 'memory',
        label: SETTINGS_SECTION_LABELS.memory,
        icon: IconBrain,
        searchText:
          'memory personal memory factory memory your memory shared memory observational recall observer reflector thresholds attachments summarize context',
      },
      {
        id: 'tools',
        label: SETTINGS_SECTION_LABELS.tools,
        icon: IconMaintenance,
        searchText: 'tools mastra connect connections integrations sessions platform project approval',
      },
      {
        id: 'skills',
        label: SETTINGS_SECTION_LABELS.skills,
        icon: IconBook,
        searchText: 'skills instructions skill.md agents load phases runner new skill edit revert',
      },
      {
        id: 'behavior',
        label: SETTINGS_SECTION_LABELS.behavior,
        icon: IconSettingsSliderHor,
        searchText: 'behavior auto approve tools smart editing notifications permissions read edit execute mcp',
      },
    ],
  },
  {
    id: 'factory',
    label: 'Factory',
    items: [
      {
        id: 'repositories',
        label: SETTINGS_SECTION_LABELS.repositories,
        icon: IconBranch,
        searchText:
          'repositories source control git branches remotes code worktrees clone order pre-clone setup teardown github gitlab',
      },
      {
        id: 'intake',
        label: SETTINGS_SECTION_LABELS.intake,
        icon: IconInboxEmpty,
        searchText: 'work intake sources accounts workspaces connect github gitlab linear jira incident vanta',
      },
      {
        id: 'factory',
        label: SETTINGS_SECTION_LABELS.factory,
        icon: IconBuildings,
        searchText:
          'factory project organization manage environment sandbox resources cpu memory workdir workspace setup builds templates triggers remove delete danger',
      },
      {
        id: 'debug',
        label: SETTINGS_SECTION_LABELS.debug,
        icon: IconBug,
        searchText: 'debug versions packages release build node mastra core factory installed running',
      },
    ],
  },
];

/**
 * The Settings sections in the sidebar. `factoryId` defaults to the route's; the boot shell passes the one in the URL,
 * before the routes that name it have matched, so it draws this same nav from the first frame.
 */
export function SettingsNavigation({ factoryId: bootFactoryId }: { factoryId?: string } = {}) {
  const section = useSettingsSection();
  const params = useParams<{ factoryId: string }>();
  const factoryId = bootFactoryId ?? params.factoryId;
  const location = useLocation();
  const closeSettings = useCloseSettings();
  const RouterLink = useMemo(() => routerLink(location.state), [location.state]);

  if (!factoryId) return null;

  const groups: SharedSettingsNavGroup[] = SETTINGS_GROUPS.map(group => ({
    ...group,
    items: group.items.map(item => ({ ...item, href: settingsSectionPath(factoryId, item.id) })),
  }));

  return (
    <SharedSettingsNavigation groups={groups} activeId={section} onBack={closeSettings} LinkComponent={RouterLink} />
  );
}

function routerLink(state: unknown) {
  return function SettingsRouterLink({ href, ...props }: AnchorHTMLAttributes<HTMLAnchorElement>) {
    return <Link to={href ?? ''} state={state} {...props} />;
  };
}
