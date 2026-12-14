import { AgentIcon } from '@mastra/playground-ui/icons/AgentIcon';
import { IconBook } from '@mastra/playground-ui/icons/central/IconBook';
import { IconClipboard2 } from '@mastra/playground-ui/icons/central/IconClipboard2';
import { IconLayoutGrid1 } from '@mastra/playground-ui/icons/central/IconLayoutGrid1';
import { IconLibrary } from '@mastra/playground-ui/icons/central/IconLibrary';
import { DatasetsIcon } from '@mastra/playground-ui/icons/DatasetsIcon';
import { ExperimentsIcon } from '@mastra/playground-ui/icons/ExperimentsIcon';
import { LogsIcon } from '@mastra/playground-ui/icons/LogsIcon';
import { McpServerIcon } from '@mastra/playground-ui/icons/McpServerIcon';
import { MetricsIcon } from '@mastra/playground-ui/icons/MetricsIcon';
import { ProcessorIcon } from '@mastra/playground-ui/icons/ProcessorIcon';
import { PromptIcon } from '@mastra/playground-ui/icons/PromptIcon';
import { ScorersIcon } from '@mastra/playground-ui/icons/ScorersIcon';
import { SettingsIcon } from '@mastra/playground-ui/icons/SettingsIcon';
import { ToolsIcon } from '@mastra/playground-ui/icons/ToolsIcon';
import { TraceIcon } from '@mastra/playground-ui/icons/TraceIcon';
import { WorkflowIcon } from '@mastra/playground-ui/icons/WorkflowIcon';
import { WorkspacesIcon } from '@mastra/playground-ui/icons/WorkspacesIcon';
import { CableIcon, MessagesSquare } from 'lucide-react';
import type { ComponentType, SVGProps } from 'react';

export type NavIcon = ComponentType<SVGProps<SVGSVGElement>>;

export interface NavItem {
  name: string;
  url: string;
  Icon: NavIcon;
  isOnMastraPlatform?: boolean;
  activePaths?: string[];
  hidden?: boolean;
  foldable?: boolean;
}

export interface NavSection {
  key: string;
  title: string;
  href?: string;
  items: NavItem[];
}

const isSignalsEnabled = typeof window !== 'undefined' && window.MASTRA_SIGNALS_UI === 'true';

const signalsNavItem: NavItem = {
  name: 'Intelligence',
  url: '/intelligence',
  activePaths: ['/intelligence'],
  Icon: IconLayoutGrid1,
  isOnMastraPlatform: true,
  hidden: !isSignalsEnabled,
};

export const mainNav: NavSection[] = [
  {
    key: 'primitives',
    title: 'Primitives',
    items: [
      {
        name: 'Agents',
        url: '/agents',
        Icon: AgentIcon,
        isOnMastraPlatform: true,
      },
      {
        name: 'Groups',
        url: '/conversations',
        Icon: MessagesSquare,
      },
      {
        name: 'Prompts',
        url: '/prompts',
        Icon: PromptIcon,
        isOnMastraPlatform: true,
      },
      {
        name: 'Workflows',
        url: '/workflows',
        Icon: WorkflowIcon,
        isOnMastraPlatform: true,
      },
      {
        name: 'Processors',
        url: '/processors',
        Icon: ProcessorIcon,
        isOnMastraPlatform: false,
        foldable: true,
      },
      {
        name: 'MCP Servers',
        url: '/mcps',
        Icon: McpServerIcon,
        isOnMastraPlatform: true,
        foldable: true,
      },
      {
        name: 'Tools',
        url: '/tools',
        Icon: ToolsIcon,
        isOnMastraPlatform: true,
        foldable: true,
      },
      {
        name: 'Connections',
        url: '/connections',
        Icon: CableIcon,
        isOnMastraPlatform: false,
        foldable: true,
      },
      {
        name: 'Workspaces',
        url: '/workspaces',
        Icon: WorkspacesIcon,
        isOnMastraPlatform: true,
        foldable: true,
      },
      {
        name: 'Knowledge',
        url: '/knowledge',
        Icon: IconLibrary,
        isOnMastraPlatform: false,
      },
    ],
  },
  {
    key: 'evaluation',
    title: 'Evaluation',
    items: [
      {
        name: 'Scorers',
        url: '/scorers',
        Icon: ScorersIcon,
        isOnMastraPlatform: true,
      },
      {
        name: 'Datasets',
        url: '/datasets',
        Icon: DatasetsIcon,
        isOnMastraPlatform: true,
      },
      {
        name: 'Experiments',
        url: '/experiments',
        Icon: ExperimentsIcon,
        isOnMastraPlatform: true,
      },
      {
        name: 'Review Queue',
        url: '/experiments/review-queue',
        Icon: IconClipboard2,
        isOnMastraPlatform: true,
      },
    ],
  },
  {
    key: 'observability',
    title: 'Observability',
    items: [
      {
        name: 'Metrics',
        url: '/metrics',
        Icon: MetricsIcon,
        isOnMastraPlatform: true,
      },
      {
        name: 'Traces',
        url: '/traces',
        Icon: TraceIcon,
        isOnMastraPlatform: true,
        // /spans is reached through the Traces/Spans switch on the traces page.
        activePaths: ['/spans', '/threads'],
      },
      signalsNavItem,
      {
        name: 'Logs',
        url: '/logs',
        Icon: LogsIcon,
        isOnMastraPlatform: true,
      },
    ],
  },
];

export const bottomNav: NavItem[] = [
  { name: 'Settings', url: '/settings', Icon: SettingsIcon, isOnMastraPlatform: false },
  { name: 'Resources', url: '/resources', Icon: IconBook, isOnMastraPlatform: true },
];

const allItems: NavItem[] = [...mainNav.flatMap(s => s.items), ...bottomNav];

export function findNavItem(url: string): NavItem | undefined {
  return allItems.find(i => i.url === url);
}
