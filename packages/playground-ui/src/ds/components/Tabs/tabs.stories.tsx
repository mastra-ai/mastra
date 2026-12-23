import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { ComponentProps, CSSProperties } from 'react';
import { Button } from '../Button/Button';
import { Txt } from '../Txt';
import { TabContent } from './tabs-content';
import { TabList } from './tabs-list';
import { Tabs } from './tabs-root';
import { Tab } from './tabs-tab';
import { IconChart3 } from '@/ds/icons/central/IconChart3';
import { IconElectrocardiogram } from '@/ds/icons/central/IconElectrocardiogram';
import { IconSettingsGear5 } from '@/ds/icons/central/IconSettingsGear5';

const meta: Meta<typeof Tabs> = {
  title: 'Design System/Navigation/Tabs',
  component: Tabs,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Tabs>;

type TabIndicatorStyle = CSSProperties & {
  '--tab-indicator-color': string;
};

const accentIndicatorStyle: TabIndicatorStyle = {
  '--tab-indicator-color': 'var(--info-indicator)',
};

export const Recommended: Story = {
  render: () => (
    <Tabs defaultTab="tab1" className="w-100">
      <TabList variant="pill">
        <Tab value="tab1">Overview</Tab>
        <Tab value="tab2">Details</Tab>
        <Tab value="tab3">Settings</Tab>
      </TabList>
      <TabContent value="tab1">
        <div className="p-4 text-foreground">Overview content goes here</div>
      </TabContent>
      <TabContent value="tab2">
        <div className="p-4 text-foreground">Details content goes here</div>
      </TabContent>
      <TabContent value="tab3">
        <div className="p-4 text-foreground">Settings content goes here</div>
      </TabContent>
    </Tabs>
  ),
};

type ContainedArgs = ComponentProps<typeof Tabs> & { moreTabs: boolean; closableTabs: boolean; attention: boolean };
type ContainedStory = StoryObj<ContainedArgs>;

const extraTabs = ['Deployments', 'Logs', 'Metrics', 'Scorers', 'Datasets', 'Integrations'];

export const InsetFrame: ContainedStory = {
  args: { moreTabs: false, closableTabs: false, attention: false },
  argTypes: {
    moreTabs: { name: 'More tabs', control: 'boolean' },
    closableTabs: { name: 'Closable tabs', control: 'boolean' },
    attention: { name: 'Traces needs attention', control: 'boolean' },
  },
  parameters: {
    layout: 'fullscreen',
  },
  render: ({ moreTabs, closableTabs, attention }) => (
    <ContainedExample
      key={`${moreTabs}-${closableTabs}`}
      attention={attention}
      moreTabs={moreTabs}
      closableTabs={closableTabs}
    />
  ),
};

function ContainedExample({
  moreTabs,
  closableTabs,
  attention,
}: Pick<ContainedArgs, 'moreTabs' | 'closableTabs' | 'attention'>) {
  const [closedTabs, setClosedTabs] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState('activity');
  const visibleTabs = ['activity', 'traces', 'settings', ...(moreTabs ? extraTabs : [])].filter(
    tab => !closedTabs.includes(tab),
  );
  const closeHandler = (tab: string) =>
    closableTabs && visibleTabs.length > 1
      ? () => {
          if (activeTab === tab) {
            const index = visibleTabs.indexOf(tab);
            const nextTab = visibleTabs[index + 1] ?? visibleTabs[index - 1];
            if (nextTab === undefined) return;
            setActiveTab(nextTab);
          }
          setClosedTabs(closed => [...closed, tab]);
        }
      : undefined;
  return (
    <main className="min-h-screen bg-sidebar p-4 sm:p-8">
      <div className="mx-auto w-full max-w-5xl">
        <Tabs defaultTab="activity" value={activeTab} onValueChange={setActiveTab} appearance="contained" frame="inset">
          <TabList>
            {visibleTabs.includes('activity') && (
              <Tab value="activity" onClose={closeHandler('activity')}>
                <IconElectrocardiogram aria-hidden="true" className="size-4" />
                Activity
                <span className="rounded-full bg-surface-overlay-strong px-2 py-0.5 text-meta tabular-nums">12</span>
              </Tab>
            )}
            {visibleTabs.includes('traces') && (
              <Tab value="traces" attention={attention} onClose={closeHandler('traces')}>
                <IconChart3 aria-hidden="true" className="size-4" />
                Traces
                <span className="rounded-full bg-surface-overlay-strong px-2 py-0.5 text-meta tabular-nums">248</span>
              </Tab>
            )}
            {visibleTabs.includes('settings') && (
              <Tab value="settings" onClose={closeHandler('settings')}>
                <IconSettingsGear5 aria-hidden="true" className="size-4" />
                Settings
              </Tab>
            )}
            {moreTabs &&
              extraTabs
                .filter(label => visibleTabs.includes(label))
                .map(label => (
                  <Tab key={label} value={label} onClose={closeHandler(label)}>
                    {label}
                  </Tab>
                ))}
          </TabList>
          <TabContent value="activity">
            <div className="grid gap-6">
              <div className="grid gap-1">
                <h2 className="text-heading text-foreground">Recent activity</h2>
                <p className="text-body text-muted-foreground">Runs and deployments from the last seven days.</p>
              </div>
              <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-background">
                <div className="flex items-center justify-between gap-4 p-4">
                  <span className="text-body text-foreground">Production deployment</span>
                  <span className="text-caption text-muted-foreground">2 minutes ago</span>
                </div>
                <div className="flex items-center justify-between gap-4 p-4">
                  <span className="text-body text-foreground">Evaluation run completed</span>
                  <span className="text-caption text-muted-foreground">18 minutes ago</span>
                </div>
              </div>
            </div>
          </TabContent>
          <TabContent value="traces">
            <p className="text-body text-muted-foreground">Trace content</p>
          </TabContent>
          <TabContent value="settings">
            <p className="text-body text-muted-foreground">Settings content</p>
          </TabContent>
          {moreTabs &&
            extraTabs
              .filter(label => visibleTabs.includes(label))
              .map(label => (
                <TabContent key={label} value={label}>
                  <p className="text-body text-muted-foreground">{label} content</p>
                </TabContent>
              ))}
        </Tabs>
      </div>
    </main>
  );
}

export const LegacyLineFallback: Story = {
  render: () => (
    <Tabs defaultTab="tab1" className="w-100">
      <TabList>
        <Tab value="tab1">Overview</Tab>
        <Tab value="tab2">Details</Tab>
        <Tab value="tab3">Settings</Tab>
      </TabList>
      <TabContent value="tab1">
        <div className="p-4 text-foreground">Line fallback content goes here</div>
      </TabContent>
      <TabContent value="tab2">
        <div className="p-4 text-foreground">Details content goes here</div>
      </TabContent>
      <TabContent value="tab3">
        <div className="p-4 text-foreground">Settings content goes here</div>
      </TabContent>
    </Tabs>
  ),
};

export const TwoTabs: Story = {
  render: () => (
    <Tabs defaultTab="input" className="w-75">
      <TabList>
        <Tab value="input">Input</Tab>
        <Tab value="output">Output</Tab>
      </TabList>
      <TabContent value="input">
        <div className="p-4 text-foreground">Input content</div>
      </TabContent>
      <TabContent value="output">
        <div className="p-4 text-foreground">Output content</div>
      </TabContent>
    </Tabs>
  ),
};

export const ManyTabs: Story = {
  render: () => (
    <Tabs defaultTab="tab1" className="w-125">
      <TabList>
        <Tab value="tab1">Overview</Tab>
        <Tab value="tab2">Usage metrics</Tab>
        <Tab value="tab3">Connected tools</Tab>
        <Tab value="tab4">Tracing options</Tab>
        <Tab value="tab5">Advanced settings</Tab>
      </TabList>
      <TabContent value="tab1">
        <div className="p-4 text-foreground">Content 1</div>
      </TabContent>
      <TabContent value="tab2">
        <div className="p-4 text-foreground">Content 2</div>
      </TabContent>
      <TabContent value="tab3">
        <div className="p-4 text-foreground">Content 3</div>
      </TabContent>
      <TabContent value="tab4">
        <div className="p-4 text-foreground">Content 4</div>
      </TabContent>
      <TabContent value="tab5">
        <div className="p-4 text-foreground">Content 5</div>
      </TabContent>
    </Tabs>
  ),
};

export const PillVariant: Story = {
  render: () => (
    <Tabs defaultTab="overview" className="w-125">
      <TabList variant="pill">
        <Tab value="overview">Overview</Tab>
        <Tab value="projects">Projects</Tab>
        <Tab value="account">Account</Tab>
      </TabList>
      <TabContent value="overview">
        <div className="p-4 text-foreground">Overview content</div>
      </TabContent>
      <TabContent value="projects">
        <div className="p-4 text-foreground">Projects content</div>
      </TabContent>
      <TabContent value="account">
        <div className="p-4 text-foreground">Account content</div>
      </TabContent>
    </Tabs>
  ),
};

export const PillGhostVariant: Story = {
  render: () => (
    <Tabs defaultTab="overview" className="w-125">
      <TabList variant="pill-ghost">
        <Tab value="overview">Overview</Tab>
        <Tab value="projects">Projects</Tab>
        <Tab value="account">Account</Tab>
      </TabList>
      <TabContent value="overview">
        <div className="p-4 text-foreground">Overview content</div>
      </TabContent>
      <TabContent value="projects">
        <div className="p-4 text-foreground">Projects content</div>
      </TabContent>
      <TabContent value="account">
        <div className="p-4 text-foreground">Account content</div>
      </TabContent>
    </Tabs>
  ),
};

const BREAKDOWN_VIEWS = ['Projects', 'Agents', 'Workflows', 'Tools', 'Models', 'Threads', 'Environments'];

/**
 * `overflow="menu"`: tabs that don't fit fold into a "+N" menu after the last one that does, and
 * the open tab always stays in the row (a metrics card's views). The default scrolls instead.
 */
export const OverflowMenu: Story = {
  render: () => (
    <div className="flex w-150 flex-col gap-6">
      {[600, 320].map(width => (
        <div key={width} style={{ width }}>
          <Tabs defaultTab="Agents">
            <TabList variant="pill" size="sm" overflow="menu">
              {BREAKDOWN_VIEWS.map(view => (
                <Tab key={view} value={view}>
                  {view}
                </Tab>
              ))}
            </TabList>
            {BREAKDOWN_VIEWS.map(view => (
              <TabContent key={view} value={view}>
                <div className="p-4 text-foreground">Breakdown by {view.toLowerCase()}</div>
              </TabContent>
            ))}
          </Tabs>
        </div>
      ))}
    </div>
  ),
};

/** `size="sm"`: the compact 24px tab with 12px labels, for card toolbars. */
/**
 * Tabs take the shared control rung: a `pill` track and a `pill-ghost` tab are as tall as a
 * Button of the same size, so they line up in one toolbar row. See Design System/Foundations/Control sizes.
 */
export const Sizes: Story = {
  render: () => (
    <div className="flex flex-col gap-4">
      {(['sm', 'md'] as const).map(size => (
        <div key={size} className="flex items-center gap-3">
          {(['pill', 'pill-ghost'] as const).map(variant => (
            <Tabs key={variant} defaultTab="busiest">
              <TabList variant={variant} size={size}>
                <Tab value="busiest">Busiest</Tab>
                <Tab value="time">Time spent</Tab>
              </TabList>
            </Tabs>
          ))}
          <Button size={size}>Button {size}</Button>
        </div>
      ))}
    </div>
  ),
};

export const FillLayout: Story = {
  parameters: {
    docs: {
      description: {
        story:
          '`layout="fill"` keeps the tab list in place and gives the rest of the root’s height to the open panel, which scrolls on its own.',
      },
    },
  },
  render: () => (
    <Tabs defaultTab="logs" layout="fill" className="h-60 w-100">
      <TabList variant="pill">
        <Tab value="logs">Logs</Tab>
        <Tab value="metrics">Metrics</Tab>
      </TabList>
      <TabContent value="logs">
        <div className="flex flex-col gap-2">
          {Array.from({ length: 20 }, (_, index) => (
            <Txt key={index} variant="body-sm">
              Log line {index + 1}
            </Txt>
          ))}
        </div>
      </TabContent>
      <TabContent value="metrics">
        <Txt variant="body-sm">Metrics content</Txt>
      </TabContent>
    </Tabs>
  ),
};

export const FloatingOverCanvas: Story = {
  parameters: {
    docs: {
      description: {
        story:
          '`floating` backs the pill track with the page background, so tabs floating over a canvas stay legible. `instant` makes the active pill jump instead of sliding, for a body that swaps at once. `layout="flow"` keeps the tabs from clipping anything.',
      },
    },
  },
  render: () => (
    <div className="relative h-40 w-100 bg-[repeating-linear-gradient(45deg,var(--border)_0_2px,transparent_2px_12px)] p-4">
      <Tabs defaultTab="graph" layout="flow" className="w-fit">
        <TabList variant="pill" size="sm" floating instant>
          <Tab value="graph">Graph</Tab>
          <Tab value="list">List</Tab>
          <Tab value="page">Page</Tab>
        </TabList>
      </Tabs>
    </div>
  ),
};

export const CustomIndicatorColor: Story = {
  render: () => (
    <div className="flex flex-col gap-8">
      <Tabs defaultTab="tab1" className="w-100">
        <TabList style={accentIndicatorStyle}>
          <Tab value="tab1">Overview</Tab>
          <Tab value="tab2">Details</Tab>
          <Tab value="tab3">Settings</Tab>
        </TabList>
        <TabContent value="tab1">
          <div className="p-4 text-foreground">Line variant with accent indicator</div>
        </TabContent>
        <TabContent value="tab2">
          <div className="p-4 text-foreground">Details content</div>
        </TabContent>
        <TabContent value="tab3">
          <div className="p-4 text-foreground">Settings content</div>
        </TabContent>
      </Tabs>

      <Tabs defaultTab="overview" className="w-100">
        <TabList variant="pill" style={accentIndicatorStyle}>
          <Tab value="overview">Overview</Tab>
          <Tab value="projects">Projects</Tab>
          <Tab value="account">Account</Tab>
        </TabList>
        <TabContent value="overview">
          <div className="p-4 text-foreground">Pill variant with accent indicator</div>
        </TabContent>
        <TabContent value="projects">
          <div className="p-4 text-foreground">Projects content</div>
        </TabContent>
        <TabContent value="account">
          <div className="p-4 text-foreground">Account content</div>
        </TabContent>
      </Tabs>
    </div>
  ),
};

export const WithClosableTabs: Story = {
  render: () => (
    <Tabs defaultTab="file1" className="w-100">
      <TabList>
        <Tab value="file1" onClose={() => console.log('Close file1')}>
          index.ts
        </Tab>
        <Tab value="file2" onClose={() => console.log('Close file2')}>
          utils.ts
        </Tab>
        <Tab value="file3" onClose={() => console.log('Close file3')}>
          types.ts
        </Tab>
      </TabList>
      <TabContent value="file1">
        <div className="p-4 text-foreground">index.ts content</div>
      </TabContent>
      <TabContent value="file2">
        <div className="p-4 text-foreground">utils.ts content</div>
      </TabContent>
      <TabContent value="file3">
        <div className="p-4 text-foreground">types.ts content</div>
      </TabContent>
    </Tabs>
  ),
};
