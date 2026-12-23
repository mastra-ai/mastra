import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { MetadataLabels } from '../board/board-card-parts';
import { CardSourceRow } from '../board/card-source-row';
import { ChangeRequestList } from '../card-panel/change-request-list';
import { CardDescription, CardDescriptionError, SourceDescriptionLoading } from './card-description';
import { CardOverview, OverviewSkeleton, SectionLoadError } from './card-overview';
import { PanelFrame } from './panel-frame';
import { overviewClass } from './session-layout';
import { PanelSubject, PanelSubjectSkeleton } from './session-panel';
import { TooltipProvider } from '@/ds/components/Tooltip';

const issue = `The ledger can only be read on screen. Accounting copies it into a spreadsheet by hand every month.

## What we need

- An **Export** button on the ledger page
- One row per entry, with the same columns as the table
- Values quoted, so a comma doesn't split a row
- Files past 100,000 rows streamed instead of buffered`;

const note = 'Start with the ledger page. The settings page can wait.';

const source = (
  <CardSourceRow
    reference="#117"
    url="https://github.com/acme/ledger/issues/117"
    state="open"
    labels={<MetadataLabels labels={['ready', 'priority: high']} />}
  />
);

const pullRequests = (
  <ChangeRequestList
    repository="acme/ledger"
    complete
    requests={[
      { url: 'https://github.com/acme/ledger/pull/128', provider: 'github', number: 128, status: 'open' },
      { url: 'https://github.com/acme/ledger/pull/121', provider: 'github', number: 121, status: 'merged' },
    ]}
  />
);

const meta = {
  title: 'Factory/Session/Card Overview',
  component: CardOverview,
  subcomponents: { CardDescription, SectionLoadError, PanelSubject },
  args: {
    source,
    description: <CardDescription source={issue} />,
    activity: pullRequests,
  },
  render: args => (
    <PanelFrame subject={<PanelSubject title="Export the ledger as CSV" />}>
      <div className={overviewClass}>
        <CardOverview {...args} />
      </div>
    </PanelFrame>
  ),
  decorators: [
    Story => (
      <TooltipProvider>
        <div className="flex w-84 flex-col overflow-hidden rounded-lg border border-border bg-surface-panel">
          <Story />
        </div>
      </TooltipProvider>
    ),
  ],
  argTypes: {
    reference: { control: false },
    source: { control: false },
    description: { control: false },
    automation: { control: false },
    workspace: { control: false },
    activity: { control: false },
  },
  parameters: {
    layout: 'centered',
    docs: {
      description: {
        component:
          "The card a session works on, in the session's side panel: where it came from, its description, then its pull requests.",
      },
    },
  },
} satisfies Meta<typeof CardOverview>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A long description is cut short until the person asks for the rest. */
export const FromAnIssue: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('link', { name: 'Open #117' })).toBeVisible();
    await waitFor(() => expect(canvas.getByRole('button', { name: 'Show more' })).toBeVisible());
  },
};

export const DescriptionExpanded: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: 'Show more' }));
    await expect(canvas.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true');
  },
};

/** Text added on the card sits under the issue's own, and says where it was written. */
export const IssueAndOwnText: Story = {
  args: { description: <CardDescription source="The ledger can only be read on screen." own={note} /> },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('heading', { name: 'Added in Factory' })).toBeVisible();
  },
};

/** A card written in Factory has no source to link to. */
export const WrittenInFactory: Story = {
  args: { source: undefined, description: <CardDescription own={note} />, activity: undefined },
};

export const DescriptionLoading: Story = {
  args: { description: <SourceDescriptionLoading /> },
};

/** The issue and the pull requests couldn't be read; what the card holds itself still shows. */
export const PartsFailed: Story = {
  args: {
    description: <CardDescription own={note} note={<CardDescriptionError />} />,
    activity: <SectionLoadError>Couldn&apos;t load pull requests.</SectionLoadError>,
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('The description could not be loaded.')).toBeVisible();
    await expect(canvas.getByText("Couldn't load pull requests.")).toBeVisible();
  },
};

export const Loading: Story = {
  render: () => (
    <PanelFrame subject={<PanelSubjectSkeleton />}>
      <div className={overviewClass}>
        <OverviewSkeleton />
      </div>
    </PanelFrame>
  ),
};
