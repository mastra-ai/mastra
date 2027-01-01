import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import { FactorySession, factorySessionSpies } from '../../../../.storybook/fixtures/factory-session';
import { CardDescription } from '../session/card-description';
import { CardOverview, OverviewSkeleton } from '../session/card-overview';
import { CardStageBar } from '../session/card-stage-bar';
import type { CardStagePhase } from '../session/card-stage-bar';
import { EmptyThreadState } from '../session/empty-thread-state';
import type { WorkspacePanelPage, WorkspaceViewerRenderer } from '../session/frame/workspace-panel-context';
import { WorkspaceSection, WorkspaceSectionSkeleton } from '../session/frame/workspace-section/workspace-section';
import { MovesGraph } from '../session/moves-graph';
import type { MovesGraphPhase } from '../session/moves-graph-model';
import { PanelFrame } from '../session/panel-frame';
import { PhasesPanel } from '../session/phases-panel';
import { overviewClass } from '../session/session-layout';
import { PanelSubject, PanelSubjectSkeleton } from '../session/session-panel';
import { SessionView } from '../session/thread/chat/components/SessionView';
import { OverlaysProvider } from '../session/thread/chat/overlays';
import { SessionFrame } from './session-frame';
import { SidebarProvider } from '@/ds/components/Sidebar';
import { IconUser } from '@/ds/icons/central/IconUser';

const spies = factorySessionSpies();

const planning: CardStagePhase = {
  id: 'planning',
  name: 'Planning',
  description: 'Factory works on it in this session',
};
const execute: CardStagePhase = {
  id: 'execute',
  name: 'Building',
  description: 'Factory works on it in the Building session',
  confirmMove: true,
};
const done: CardStagePhase = { id: 'done', name: 'Done', description: 'Marks it done', confirmMove: true };

const HOUR = 3_600_000;
const now = Date.parse('2026-12-04T14:00:00Z');
const phases: MovesGraphPhase[] = [
  { id: 'intake', name: 'Intake', icon: { name: 'circle-arrow' } },
  { id: 'triage', name: 'Triage', working: true, icon: { name: 'burst', hue: 44 } },
  { id: 'planning', name: 'Planning', working: true, icon: { name: 'progress-quarter', hue: 181 } },
  { id: 'execute', name: 'Building', working: true, icon: { name: 'progress-half', hue: 256 } },
];
const history = (
  [
    ['intake', 27, 18],
    ['triage', 18, 9],
    ['planning', 9, 1],
    ['execute', 1, undefined],
  ] as const
).map(([stage, from, to]) => ({
  stage,
  enteredAt: new Date(now - from * HOUR).toISOString(),
  exitedAt: to === undefined ? null : new Date(now - to * HOUR).toISOString(),
}));

const longDescription = Array.from(
  { length: 24 },
  (_, index) => `${index + 1}. Accounting copies the ledger into a spreadsheet by hand every month.`,
).join('\n');

/** A session the person started: its title, its branch and nothing of a card. */
const sessionPanel: WorkspacePanelPage = {
  subject: lead => (
    <PanelSubject
      lead={lead}
      icon={<IconUser aria-hidden tone="muted" className="size-icon-md" />}
      title="Ledger CSV export"
    />
  ),
  overview: () => null,
  panels: workspace => workspace?.({ repository: 'acme/ledger' }),
};

const cardPanel: WorkspacePanelPage = {
  subject: lead => <PanelSubject lead={lead} title="Export the ledger as CSV" />,
  overview: () => <CardOverview description={<CardDescription own={longDescription} />} />,
  panels: workspace => (
    <>
      {workspace?.({ repository: 'acme/ledger' })}
      <PhasesPanel history={history} phases={phases} now={now}>
        <MovesGraph history={history} phases={phases} now={now} />
      </PhasesPanel>
    </>
  ),
};

const loadingPanel: WorkspacePanelPage = {
  subject: lead => <PanelSubjectSkeleton lead={lead} />,
  overview: () => <OverviewSkeleton />,
  panels: () => <WorkspaceSectionSkeleton />,
};

/** The overview Factory's workspace viewer opens on. */
const renderViewer: WorkspaceViewerRenderer = ({ panel }) =>
  panel.page ? (
    <PanelFrame
      subject={panel.page.subject(undefined)}
      panels={panel.page.panels?.(({ repository } = {}) => (
        <WorkspaceSection
          workspace={{ branch: 'dana/ledger-export', baseBranch: 'main', repository }}
          changes={{
            state: 'read',
            stats: {
              files: [
                { path: 'src/ledger/export.ts', status: 'added', additions: 84, deletions: 0 },
                { path: 'src/ledger/ledger-page.tsx', status: 'modified', additions: 22, deletions: 9 },
              ],
              additions: 106,
              deletions: 9,
            },
          }}
          onOpen={fn()}
        />
      ))}
    >
      <div className={overviewClass}>{panel.page.overview()}</div>
    </PanelFrame>
  ) : null;

const SIDEBAR_STORAGE_KEY = 'story-session-frame';

const meta = {
  title: 'Factory/Session/Page Frame',
  component: SessionFrame,
  // Toggling the sidebar saves its state, which would win over the story's own on the next visit.
  beforeEach: () => {
    localStorage.removeItem(`${SIDEBAR_STORAGE_KEY}:sidebar:state`);
  },
  args: {
    slots: { title: 'Ledger CSV export', panel: sessionPanel },
    renderViewer,
    children: <SessionView emptyState={<EmptyThreadState />} />,
  },
  decorators: [
    (Story, { parameters }) => (
      <SidebarProvider defaultState={parameters.sidebar ?? 'default'} storageKey={SIDEBAR_STORAGE_KEY}>
        <OverlaysProvider globalSearch>
          <FactorySession spies={spies} host={{ workspacePath: '/workspaces/ledger-export' }}>
            <div className="mx-auto h-screen" style={{ width: parameters.pageWidth ?? 'max(100%, 75rem)' }}>
              <Story />
            </div>
          </FactorySession>
        </OverlaysProvider>
      </SidebarProvider>
    ),
  ],
  argTypes: {
    slots: { control: false, description: "The header's title or stage bar, and the panel's page." },
    renderViewer: { control: false },
    children: { control: false },
  },
  parameters: {
    layout: 'fullscreen',
    docs: {
      story: { inline: false, height: '620px' },
      description: {
        component:
          "A session page's header and side panel around its thread. The panel docks beside the thread when the page has room for both, and opens as a popover when it doesn't.",
      },
    },
  },
} satisfies Meta<typeof SessionFrame>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PersonalSession: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const panel = within(canvas.getByRole('complementary', { name: 'Session panel' }));
    await waitFor(() => expect(panel.getByRole('region', { name: 'Workspace' })).toBeVisible());
    await expect(canvas.getByRole('heading', { level: 1, name: 'Ledger CSV export' })).toBeVisible();
  },
};

/** A card's session swaps the title for the card's stages. */
export const CardSession: Story = {
  args: {
    slots: {
      headerCenter: (
        <CardStageBar current={planning} track={[planning, execute, done]} stop={[]} next={execute} onMove={fn()} />
      ),
      panel: cardPanel,
    },
  },
  play: async ({ canvasElement }) => {
    const panel = within(within(canvasElement).getByRole('complementary', { name: 'Session panel' }));
    await waitFor(() => expect(panel.getByText('Export the ledger as CSV')).toBeVisible());
    await expect(panel.getByRole('region', { name: 'Phases' })).toBeVisible();
  },
};

/** Whatever grows, the cards stay within the page: the first one scrolls, the ones under it keep their height. */
export const LongCard: Story = {
  args: CardSession.args,
  play: async ({ canvasElement }) => {
    const panel = within(within(canvasElement).getByRole('complementary', { name: 'Session panel' }));
    await userEvent.click(await panel.findByRole('button', { name: 'Show more' }));
    const phasesCard = panel.getByRole('region', { name: 'Phases' });
    await waitFor(() =>
      expect(phasesCard.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        canvasElement.getBoundingClientRect().bottom,
      ),
    );
  },
};

export const PanelHidden: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Session panel' }));
    await expect(canvas.getByRole('button', { name: 'Session panel' })).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(canvas.getByRole('region', { name: 'Workspace' })).not.toBeVisible());
  },
};

/** The page is too narrow for both, so the panel opens over the thread. */
export const NarrowPage: Story = {
  parameters: { pageWidth: 'min(100%, 47.5rem)' },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Session panel' }));
    const body = within(canvasElement.ownerDocument.body);
    await waitFor(() => expect(body.getByRole('region', { name: 'Workspace' })).toBeVisible());
  },
};

/** With the app's sidebar collapsed, the header holds the button that brings it back. */
export const SidebarCollapsed: Story = {
  parameters: { sidebar: 'collapsed' },
};

/** The host is still reading the card and its workspace. */
export const LoadingPanel: Story = { args: { slots: { panel: loadingPanel } } };
