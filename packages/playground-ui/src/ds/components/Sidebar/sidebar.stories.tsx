import type { Meta, StoryObj } from '@storybook/react-vite';
import { useId, useRef, useState } from 'react';
import { Sidebar, useSidebar, useSidebarSectionOpen } from './index';
import { Avatar } from '@/ds/components/Avatar';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/ds/components/Dialog';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Input } from '@/ds/components/Input';
import { LogoWithoutText } from '@/ds/components/Logo';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { LogsIcon, MetricsIcon, TraceIcon } from '@/ds/icons';
import { IconAgents } from '@/ds/icons/central/IconAgents';
import { IconBell2 } from '@/ds/icons/central/IconBell2';
import { IconBlocks } from '@/ds/icons/central/IconBlocks';
import { IconBox } from '@/ds/icons/central/IconBox';
import { IconCloud } from '@/ds/icons/central/IconCloud';
import { IconExclamationTriangle } from '@/ds/icons/central/IconExclamationTriangle';
import { IconHome } from '@/ds/icons/central/IconHome';
import { IconKey2 } from '@/ds/icons/central/IconKey2';
import { IconLab } from '@/ds/icons/central/IconLab';
import { IconLayoutGrid1 } from '@/ds/icons/central/IconLayoutGrid1';
import { IconLibrary } from '@/ds/icons/central/IconLibrary';
import { IconMagnifyingGlass } from '@/ds/icons/central/IconMagnifyingGlass';
import { IconMaintenance } from '@/ds/icons/central/IconMaintenance';
import { IconPlugin1 } from '@/ds/icons/central/IconPlugin1';
import { IconPlusMedium } from '@/ds/icons/central/IconPlusMedium';
import { IconServer1 } from '@/ds/icons/central/IconServer1';
import { IconSettingsGear5 } from '@/ds/icons/central/IconSettingsGear5';
import { IconTodos } from '@/ds/icons/central/IconTodos';
import { IconUserDuo } from '@/ds/icons/central/IconUserDuo';
import { WorkflowIcon } from '@/ds/icons/WorkflowIcon';
import { focusRing } from '@/ds/primitives/transitions';
import { KeyboardShortcutsProvider } from '@/lib/keyboard/keyboard-shortcuts-context';
import { useKeydown } from '@/lib/keyboard/use-keydown';
import { cn } from '@/lib/utils';

const meta: Meta<typeof Sidebar> = {
  title: 'Design System/Layout/Sidebar',
  component: Sidebar,
  decorators: [
    (Story, context) => (
      <KeyboardShortcutsProvider>
        <Sidebar.Provider
          defaultWidth={240}
          minWidth={200}
          maxWidth={480}
          collapseBelow={180}
          storageKey={`sidebar-story:${context.id}`}
        >
          <SidebarStoryShortcuts />
          <TooltipProvider>
            <Story />
          </TooltipProvider>
        </Sidebar.Provider>
      </KeyboardShortcutsProvider>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'A composable product-navigation shell. Use Header for contextual product controls or the optional CommandHeader for compact brand and search utilities. FooterMeta supports self-hosted version metadata and a relocated collapse control.',
      },
    },
  },
};

export default meta;
type Story = StoryObj<typeof Sidebar>;

function SidebarStoryShortcuts() {
  const { toggleSidebar } = useSidebar();
  useKeydown({ '[': toggleSidebar }, { repeat: false });
  return null;
}

type SidebarStoryProps = {
  header?: 'default' | 'command';
  version?: string;
  variant?: 'default' | 'raised';
  /** Customize sidebar rearranges the whole sidebar rather than only showing and hiding its optional links. */
  customizable?: boolean;
  reorderable?: boolean;
};

function SidebarSearchDialog() {
  return (
    <Dialog>
      <DialogTrigger
        render={
          <Sidebar.SearchTrigger aria-label="Search" shortcut="⌘ K">
            <IconMagnifyingGlass />
          </Sidebar.SearchTrigger>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Search</DialogTitle>
          <DialogDescription>Find projects, pages, and settings.</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Input aria-label="Search projects, pages, and settings" placeholder="Search" autoFocus />
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

function storyViewForUrl(pathname: string) {
  if (pathname === '/gateway' || pathname.startsWith('/gateway/')) return 'gateway';
  if (pathname === '/environments' || pathname.startsWith('/environments/')) return 'environments';
  if (pathname === '/settings') return 'settings';
  return undefined;
}

function SidebarStory({
  header = 'default',
  version,
  variant = 'default',
  customizable,
  reorderable,
}: SidebarStoryProps) {
  const { state, expand } = useSidebar();
  const [view, setView] = useState('root');
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  function openView(nextView: string) {
    expand();
    setView(nextView);
  }

  return (
    <div className={variant === 'raised' ? 'flex h-dvh w-dvw bg-sidebar' : 'flex h-dvh w-dvw bg-background'}>
      <Sidebar variant={variant === 'default' ? 'divided' : variant}>
        {header === 'command' ? (
          <Sidebar.CommandHeader>
            <a href="/projects" aria-label="Project list" className={cn('flex min-w-0 flex-1 rounded-md', focusRing)}>
              <Sidebar.Brand
                logo={<LogoWithoutText className="size-6" />}
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate">Mastra</span>
                    <Sidebar.Badge>Beta</Sidebar.Badge>
                  </span>
                }
              />
            </a>
            <SidebarSearchDialog />
          </Sidebar.CommandHeader>
        ) : (
          <Sidebar.Header collapsedLogo={<LogoWithoutText className="size-6" />}>
            <a href="/projects" aria-label="Project list" className={cn('flex min-w-0 flex-1 rounded-md', focusRing)}>
              <Sidebar.Brand logo={<LogoWithoutText className="size-6" />} title="Mastra Platform" />
            </a>
            <Sidebar.Badge>Staging</Sidebar.Badge>
            <Sidebar.Trigger />
          </Sidebar.Header>
        )}

        <Sidebar.Nav>
          <Sidebar.NavStack value={view} onValueChange={setView} viewForUrl={storyViewForUrl}>
            <Sidebar.NavStack.Root>
              <Sidebar.Sections
                customizable={customizable}
                reorderable={reorderable}
                sections={[
                  {
                    key: 'overview',
                    links: [{ name: 'Overview', url: '/', icon: <IconHome /> }],
                  },
                  {
                    key: 'observability',
                    title: 'Observability',
                    links: [
                      { name: 'Metrics', url: '/metrics', icon: <MetricsIcon /> },
                      { name: 'Traces', url: '/traces', icon: <TraceIcon />, isActive: true },
                      { name: 'Intelligence', url: '/intelligence', icon: <IconLayoutGrid1 /> },
                      { name: 'Logs', url: '/logs', icon: <LogsIcon /> },
                    ],
                  },
                  {
                    key: 'infrastructure',
                    title: 'Infrastructure',
                    links: [
                      { name: 'Deploys', url: '/deploys', icon: <IconBox /> },
                      { name: 'Gateway', url: '/gateway', icon: <WorkflowIcon /> },
                      { name: 'Databases', url: '/databases', icon: <IconServer1 /> },
                    ],
                    moreLinks: [
                      { name: 'Tools', url: '/tools', icon: <IconMaintenance /> },
                      { name: 'Workspaces', url: '/workspaces', icon: <IconLayoutGrid1 /> },
                    ],
                  },
                  {
                    key: 'evals',
                    title: 'Evals',
                    links: [{ name: 'Experiments', url: '/experiments', icon: <IconLab /> }],
                  },
                  {
                    key: 'agent-learning',
                    title: 'Agent Learning',
                    links: [{ name: 'Issues', url: '/issues', icon: <IconTodos /> }],
                  },
                  {
                    key: 'project-settings',
                    separator: true,
                    links: [
                      { name: 'Environments', url: '/environments', icon: <IconAgents /> },
                      { name: 'Settings', url: '/settings', icon: <IconSettingsGear5 /> },
                    ],
                  },
                ]}
              />
            </Sidebar.NavStack.Root>

            <Sidebar.NavStack.View value="gateway" title="Gateway" returnFocusRef={menuTriggerRef}>
              <Sidebar.NavList>
                <Sidebar.NavLink link={{ name: 'API keys', url: '/gateway/api-keys', icon: <IconKey2 /> }} isActive />
                <Sidebar.NavLink link={{ name: 'Usage', url: '/gateway/usage', icon: <MetricsIcon /> }} />
                <Sidebar.NavLink link={{ name: 'Threads', url: '/gateway/threads', icon: <WorkflowIcon /> }} />
                <Sidebar.NavLink link={{ name: 'Logs', url: '/gateway/logs', icon: <LogsIcon /> }} />
                <Sidebar.NavLink link={{ name: 'Settings', url: '/gateway/settings', icon: <IconSettingsGear5 /> }} />
              </Sidebar.NavList>
            </Sidebar.NavStack.View>

            <Sidebar.NavStack.View value="environments" title="Environments" returnFocusRef={menuTriggerRef}>
              <Sidebar.NavList>
                <Sidebar.NavLink link={{ name: 'Environments', url: '/environments', icon: <IconAgents /> }} isActive />
                <Sidebar.NavLink link={{ name: 'Environment variables', url: '/variables', icon: <IconKey2 /> }} />
              </Sidebar.NavList>
            </Sidebar.NavStack.View>

            <Sidebar.NavStack.View value="settings" title="Settings" returnFocusRef={menuTriggerRef}>
              <Sidebar.NavList>
                <Sidebar.NavLink link={{ name: 'General', url: '/settings', icon: <IconSettingsGear5 /> }} isActive />
                <Sidebar.NavLink link={{ name: 'Connect', url: '/settings/connect', icon: <IconPlugin1 /> }} />
              </Sidebar.NavList>
            </Sidebar.NavStack.View>
          </Sidebar.NavStack>
        </Sidebar.Nav>

        <Sidebar.Footer>
          <Sidebar.Meter
            label="Credits"
            value="$4"
            status="Credits are low"
            tone="warning"
            icon={<IconExclamationTriangle tone="warning" className="size-3 shrink-0" aria-hidden />}
            href="/organization/billing"
            linkLabel="Credit balance"
          />
          <DropdownMenu>
            <Sidebar.NavList>
              <Sidebar.NavLink
                link={{ name: 'Justin Levine', url: '#', icon: <Avatar name="Justin Levine" size="sm" /> }}
                render={
                  <DropdownMenu.Trigger
                    ref={menuTriggerRef}
                    aria-label={state === 'collapsed' ? 'Justin Levine menu' : undefined}
                  >
                    <Avatar name="Justin Levine" size="sm" />
                    <Sidebar.NavLabel state={state}>Justin Levine</Sidebar.NavLabel>
                  </DropdownMenu.Trigger>
                }
              />
            </Sidebar.NavList>
            <DropdownMenu.Content align="start" sideOffset={8} className="w-64">
              <div className="px-2 py-1 text-meta text-muted-foreground">justin@mastra.ai</div>
              <DropdownMenu.Separator />
              <DropdownMenu.Item onSelect={() => openView('gateway')}>
                <WorkflowIcon />
                Gateway
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => openView('environments')}>
                <IconAgents />
                Environments
              </DropdownMenu.Item>
              <DropdownMenu.Item onSelect={() => openView('settings')}>
                <IconSettingsGear5 />
                Settings
              </DropdownMenu.Item>
              <DropdownMenu.Separator />
              <div className="px-2 py-1 text-meta text-muted-foreground">Mastra</div>
              <DropdownMenu.Item>
                <IconUserDuo />
                Organization settings
              </DropdownMenu.Item>
              <DropdownMenu.Item>
                <IconBell2 />
                Notifications
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
          {header === 'command' || version ? (
            <Sidebar.FooterMeta action={header === 'command' ? <Sidebar.Trigger /> : undefined}>
              {version}
            </Sidebar.FooterMeta>
          ) : null}
        </Sidebar.Footer>
      </Sidebar>

      <main className="min-w-0 flex-1 p-6">
        <Sidebar.MobileTrigger className="mb-4" />
        <h1 className="text-heading text-foreground">Main content</h1>
        <p className="mt-2 text-body text-muted-foreground">
          Product navigation stays compact while route-derived views take over the sidebar body.
        </p>
      </main>
    </div>
  );
}

export const Default: Story = {
  render: () => <SidebarStory />,
  parameters: {
    docs: {
      description: {
        story:
          'The standard header keeps contextual controls and collapse together. It does not include global search.',
      },
    },
  },
};

export const Customizable: Story = {
  render: () => <SidebarStory customizable />,
  parameters: {
    docs: {
      description: {
        story:
          'With `customizable`, More opens Customize sidebar to show or hide the optional links, and a group ends with More even when nothing is folded. `reorderable` turns this on too. Unset, it follows whether any section has `moreLinks`; with `customizable={false}`, More only appears when it holds folded links.',
      },
    },
  },
};

export const Reorderable: Story = {
  render: () => <SidebarStory reorderable />,
  parameters: {
    docs: {
      description: {
        story:
          'With `reorderable`, More → Customize sidebar rearranges the whole sidebar: drag links by their grip within or between groups, hide any link, add groups, and reset.',
      },
    },
  },
};

export const CommandHeader: Story = {
  render: () => <SidebarStory header="command" />,
  parameters: {
    docs: {
      description: {
        story:
          'The optional command header pairs compact product identity with a global search trigger. Collapse moves to the footer.',
      },
    },
  },
};

export const SelfHostedCommandHeader: Story = {
  render: () => <SidebarStory header="command" version="Mastra v0.24.6" />,
  parameters: {
    docs: {
      description: {
        story:
          'Self-hosted products may add their running version through FooterMeta without changing the sidebar root API.',
      },
    },
  },
};

export const Raised: Story = {
  render: () => <SidebarStory variant="raised" />,
  parameters: {
    docs: {
      description: {
        story:
          'The raised variant places the sidebar contents on a raised surface that bleeds off the left edge. On mobile it falls back to the standard drawer.',
      },
    },
  },
};

const RECENT_THREADS = [
  'Fix flaky deploy',
  'Billing webhook',
  'Docs typo',
  'Rename env vars',
  'Trace sampling',
  'Retry policy',
  'Slack alerts',
];
const FOLDED_THREAD_COUNT = 5;

function ShowMoreStory() {
  const [expanded, setExpanded] = useState(false);
  const visibleThreads = expanded ? RECENT_THREADS : RECENT_THREADS.slice(0, FOLDED_THREAD_COUNT);
  return (
    <div className="flex h-screen">
      <Sidebar>
        <Sidebar.Nav>
          <Sidebar.NavHeader icon={<IconTodos />}>Recent threads</Sidebar.NavHeader>
          <Sidebar.NavList>
            {visibleThreads.map(name => (
              <Sidebar.NavLink key={name} link={{ name, url: '#' }} />
            ))}
          </Sidebar.NavList>
          <Sidebar.NavShowMore
            foldedCount={RECENT_THREADS.length - FOLDED_THREAD_COUNT}
            expanded={expanded}
            onExpandedChange={setExpanded}
          />
        </Sidebar.Nav>
      </Sidebar>
    </div>
  );
}

export const ShowMore: Story = {
  render: () => <ShowMoreStory />,
  parameters: {
    docs: {
      description: {
        story:
          'NavShowMore folds a long nav list to its first rows. It hides itself when the sidebar collapses to its rail and when nothing is folded.',
      },
    },
  },
};

const AGENTS = ['Researcher', 'Planner', 'Writer', 'Reviewer', 'Deployer', 'Support', 'Analyst', 'Scheduler'];
const SHOWN_AGENTS = 5;

function CollapsibleSectionStory() {
  const [open, setOpen] = useSidebarSectionOpen('story-agents', { defaultOpen: true });
  const [all, setAll] = useState(false);
  const id = useId();
  // The agent you're on stays listed when it's past the first five, and in sight while the section is closed.
  const current = 'Analyst';
  const folded = AGENTS.filter((name, index) => index < SHOWN_AGENTS || name === current);
  const shown = all ? AGENTS : folded;
  return (
    <div className="flex h-screen">
      <Sidebar>
        <Sidebar.Nav>
          <Sidebar.NavSection aria-label="Project">
            <Sidebar.NavList>
              <Sidebar.NavLink link={{ name: 'Overview', url: '#', icon: <IconHome /> }} />
              <Sidebar.NavLink link={{ name: 'Traces', url: '#', icon: <TraceIcon /> }} />
              <Sidebar.NavLink link={{ name: 'Logs', url: '#', icon: <LogsIcon /> }} />
            </Sidebar.NavList>
          </Sidebar.NavSection>
          <Sidebar.NavSection aria-label="Agents">
            <Sidebar.NavHeader
              open={open}
              onOpenChange={setOpen}
              controls={id}
              action={
                <Sidebar.NavAction aria-label="New agent">
                  <IconPlusMedium />
                </Sidebar.NavAction>
              }
            >
              Agents
            </Sidebar.NavHeader>
            <Sidebar.NavFoldAround
              id={id}
              open={open}
              rows={[
                ...shown.map(name => ({
                  key: name,
                  isActive: name === current,
                  row: <Sidebar.NavLink link={{ name, url: '#', icon: <IconAgents /> }} isActive={name === current} />,
                })),
                // Show more is the last row, so it folds with the others.
                {
                  key: 'show-more',
                  row: (
                    <li>
                      <Sidebar.NavShowMore
                        variant="row"
                        controls={id}
                        foldedCount={AGENTS.length - folded.length}
                        expanded={all}
                        onExpandedChange={setAll}
                      />
                    </li>
                  ),
                },
              ]}
            />
          </Sidebar.NavSection>
        </Sidebar.Nav>
      </Sidebar>
    </div>
  );
}

export const CollapsibleSection: Story = {
  render: () => <CollapsibleSectionStory />,
  parameters: {
    docs: {
      description: {
        story:
          'A NavHeader given `open` and `onOpenChange` becomes a toggle with a chevron, and its rows sit in a NavFold that opens and closes in place. NavFoldAround keeps the current agent (Analyst) in sight while closed, and useSidebarSectionOpen keeps the choice in this browser.',
      },
    },
  },
};

function ShowMoreRowStory() {
  const [expanded, setExpanded] = useState(false);
  const visibleThreads = expanded ? RECENT_THREADS : RECENT_THREADS.slice(0, FOLDED_THREAD_COUNT);
  return (
    <div className="flex h-screen">
      <Sidebar>
        <Sidebar.Nav>
          <Sidebar.NavHeader>Recent threads</Sidebar.NavHeader>
          <Sidebar.NavList>
            {visibleThreads.map(name => (
              <Sidebar.NavLink key={name} link={{ name, url: '#', icon: <IconTodos /> }} />
            ))}
            <li>
              <Sidebar.NavShowMore
                variant="row"
                foldedCount={RECENT_THREADS.length - FOLDED_THREAD_COUNT}
                expanded={expanded}
                onExpandedChange={setExpanded}
              />
            </li>
          </Sidebar.NavList>
        </Sidebar.Nav>
      </Sidebar>
    </div>
  );
}

export const ShowMoreRow: Story = {
  render: () => <ShowMoreRowStory />,
  parameters: {
    docs: {
      description: {
        story:
          'The `row` variant of NavShowMore is a quiet nav row: a small ellipsis in the icon slot, so "Show N more" lines up with the labels above it.',
      },
    },
  },
};

const OLDER_THREADS = ['Billing export', 'Webhook retries', 'Search tuning', 'Docs feedback'];

function LoadMoreRowStory() {
  const [threads, setThreads] = useState(RECENT_THREADS.slice(0, FOLDED_THREAD_COUNT));
  const [loading, setLoading] = useState(false);
  const hasMore = threads.length < FOLDED_THREAD_COUNT + OLDER_THREADS.length;
  const loadMore = () => {
    setLoading(true);
    // Stands in for the request that reads the next page.
    setTimeout(() => {
      setThreads(current => {
        const loaded = current.length - FOLDED_THREAD_COUNT;
        return [...current, ...OLDER_THREADS.slice(loaded, loaded + 2)];
      });
      setLoading(false);
    }, 1200);
  };
  return (
    <div className="flex h-screen">
      <Sidebar>
        <Sidebar.Nav>
          <Sidebar.NavHeader>Threads</Sidebar.NavHeader>
          <Sidebar.NavList>
            {threads.map(name => (
              <Sidebar.NavLink key={name} link={{ name, url: '#', icon: <IconTodos /> }} />
            ))}
            {hasMore && (
              <li>
                <Sidebar.NavShowMore variant="row" loading={loading} onLoadMore={loadMore} />
              </li>
            )}
          </Sidebar.NavList>
        </Sidebar.Nav>
      </Sidebar>
    </div>
  );
}

export const LoadMoreRow: Story = {
  render: () => <LoadMoreRowStory />,
  parameters: {
    docs: {
      description: {
        story:
          "Given `onLoadMore` instead of a count, the `row` variant's Show more loads the next page of a list whose length isn't known yet. While `loading`, a loader takes the ellipsis's place after the same 150ms as Button's, and clicks do nothing.",
      },
    },
  },
};

const GROUPS = [
  {
    key: 'resources',
    title: 'Resources',
    icon: <IconBlocks />,
    links: [
      { name: 'Knowledge', url: '#knowledge', icon: <IconLibrary /> },
      { name: 'Connect', url: '#connect', icon: <IconPlugin1 /> },
    ],
  },
  {
    key: 'observability',
    title: 'Observability',
    icon: <MetricsIcon />,
    links: [
      { name: 'Traces', url: '#traces', icon: <TraceIcon /> },
      { name: 'Logs', url: '#logs', icon: <LogsIcon /> },
    ],
  },
  {
    key: 'infrastructure',
    title: 'Infrastructure',
    icon: <IconCloud />,
    links: [
      { name: 'Deploys', url: '#deploys', icon: <IconBox /> },
      { name: 'Settings', url: '#settings', icon: <IconSettingsGear5 /> },
    ],
  },
];

function NavGroupStory() {
  const [open, setOpen] = useState<Record<string, boolean>>({ observability: true });
  const current = '#logs';
  return (
    <div className="flex h-screen">
      <Sidebar>
        <Sidebar.Nav>
          <Sidebar.NavSection aria-label="Project">
            <Sidebar.NavList>
              <Sidebar.NavLink link={{ name: 'Overview', url: '#', icon: <IconHome /> }} />
              {GROUPS.map(group => (
                <Sidebar.NavGroup
                  key={group.key}
                  title={group.title}
                  icon={group.icon}
                  open={open[group.key] ?? false}
                  onOpenChange={next => setOpen(prev => ({ ...prev, [group.key]: next }))}
                  isActive={group.links.some(link => link.url === current)}
                >
                  {group.links.map(link => (
                    <Sidebar.NavLink key={link.url} link={link} isActive={link.url === current} />
                  ))}
                </Sidebar.NavGroup>
              ))}
            </Sidebar.NavList>
          </Sidebar.NavSection>
        </Sidebar.Nav>
      </Sidebar>
    </div>
  );
}

export const NavGroup: Story = {
  render: () => <NavGroupStory />,
  parameters: {
    docs: {
      description: {
        story:
          'A NavGroup is a row that unfolds its pages in place under it, along a thin line under its icon. Closed, it lights up when one of its pages is the current one.',
      },
    },
  },
};
