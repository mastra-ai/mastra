import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Button } from '../Button';
import { EmptyStateArt } from '../EmptyStateArt';
import { EmptyStateIllustration } from './empty-state-illustration';
import { EmptyState } from './EmptyState';
import { IconArrowUpRight } from '@/ds/icons/central/IconArrowUpRight';
import { IconInboxEmpty } from '@/ds/icons/central/IconInboxEmpty';

const meta: Meta<typeof EmptyState> = {
  title: 'Design System/Feedback/EmptyState',
  component: EmptyState,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof EmptyState>;

export const Default: Story = {
  args: {
    titleSlot: 'No items yet',
    descriptionSlot: 'Get started by creating your first item.',
    actionSlot: <Button>Create item</Button>,
  },
};

export const NoResults: Story = {
  args: {
    titleSlot: 'No results found',
    descriptionSlot: 'Try adjusting your search or filters to find what you are looking for.',
    actionSlot: <Button>Clear filters</Button>,
  },
};

export const NoFiles: Story = {
  args: {
    titleSlot: 'No files',
    descriptionSlot: 'Upload your first file to get started.',
    actionSlot: <Button>Upload file</Button>,
  },
};

export const NoTeamMembers: Story = {
  args: {
    titleSlot: 'No team members',
    descriptionSlot: 'Invite your team members to collaborate on this project.',
    actionSlot: <Button>Invite members</Button>,
  },
};

export const WithoutAction: Story = {
  args: {
    titleSlot: 'All caught up!',
    descriptionSlot: 'You have no pending notifications.',
    actionSlot: null,
  },
};

/** `framed` draws a dashed frame: the spot an empty list's first item will take. */
export const Framed: Story = {
  args: {
    framed: true,
    iconSlot: null,
    titleSlot: 'No MCP clients configured yet.',
    descriptionSlot: 'Add one to get started.',
    actionSlot: <Button size="sm">Add MCP client</Button>,
  },
};

export const CustomHeading: Story = {
  args: {
    as: 'h1',
    iconSlot: <IconInboxEmpty />,
    titleSlot: 'Welcome to the App',
    descriptionSlot: 'This is your dashboard. Start by exploring the features.',
    actionSlot: <Button>Get started</Button>,
  },
};

export const Fill: Story = {
  parameters: { layout: 'fullscreen' },
  args: {
    titleSlot: 'Your inbox is empty',
    descriptionSlot: 'The fill variant centers the block in the full height of its parent.',
    actionSlot: <Button>Go to traces</Button>,
    variant: 'fill',
  },
  render: args => (
    <div className="h-120 border border-dashed border-border">
      <EmptyState {...args} />
    </div>
  ),
};

export const ErrorTone: Story = {
  args: {
    tone: 'error',
    titleSlot: 'Unable to load traces',
    descriptionSlot: 'The observability store did not respond. Check the connection and try again.',
    actionSlot: <Button>Try again</Button>,
  },
};

export const Illustrated: Story = {
  args: {
    iconSlot: <EmptyStateIllustration name="traces" />,
    titleSlot: 'No traces yet',
    descriptionSlot: 'Traces appear here when your agents run.',
    actionSlot: <Button>Open setup</Button>,
  },
};

export const IllustratedError: Story = {
  args: {
    tone: 'error',
    iconSlot: <EmptyStateIllustration name="logs" />,
    titleSlot: 'Couldn’t load logs',
    descriptionSlot: 'The request timed out. Try again in a moment.',
    actionSlot: <Button>Retry</Button>,
  },
};

const illustrations = [
  ['traces', 'Traces'],
  ['logs', 'Logs'],
  ['api-keys', 'API keys'],
  ['environments', 'Environments'],
  ['requests', 'Requests'],
  ['databases', 'Databases'],
  ['threads', 'Threads'],
  ['deploys', 'Deploys'],
  ['no-charges', 'Charges'],
  ['no-alerts', 'Alerts'],
  ['no-destinations', 'Destinations'],
] as const;

export const AllIllustrations: Story = {
  parameters: { layout: 'padded' },
  render: () => (
    <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-4">
      {illustrations.map(([illustration, title]) => (
        <EmptyState
          key={illustration}
          iconSlot={<EmptyStateIllustration name={illustration} />}
          titleSlot={title}
          descriptionSlot="Deploy a project to see its history here."
          actionSlot={<Button>View projects</Button>}
        />
      ))}
    </div>
  ),
};

export const ErrorIllustrations: Story = {
  parameters: { layout: 'padded' },
  render: () => (
    <div className="grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-3">
      <EmptyState
        tone="error"
        iconSlot={<EmptyStateIllustration name="disconnected" />}
        titleSlot="Couldn’t load logs"
        descriptionSlot="Check your connection and try again."
        actionSlot={<Button>Retry</Button>}
      />
      <EmptyState
        tone="error"
        iconSlot={<EmptyStateIllustration name="locked" />}
        titleSlot="Couldn’t load API keys"
        descriptionSlot="Your session expired. Sign in again to continue."
        actionSlot={<Button>Sign in</Button>}
      />
      <EmptyState
        tone="error"
        iconSlot={<EmptyStateIllustration name="rate-limited" />}
        titleSlot="Couldn’t load requests"
        descriptionSlot="Too many requests. Wait a moment and try again."
        actionSlot={<Button>Retry</Button>}
      />
      <EmptyState
        tone="error"
        iconSlot={<EmptyStateIllustration name="server-error" />}
        titleSlot="Couldn’t load deploys"
        descriptionSlot="The server returned an error. Try again in a moment."
        actionSlot={<Button>Retry</Button>}
      />
      <EmptyState
        tone="error"
        iconSlot={<EmptyStateIllustration name="not-a-member" />}
        titleSlot="Couldn’t load API keys"
        descriptionSlot="You’re not a member of this organization."
        actionSlot={<Button>Go to your organization</Button>}
      />
    </div>
  ),
};

const SETUP_STEPS = [
  'Creating storage buckets…',
  'Attaching them to each environment…',
  'Mounting the file system…',
  'Almost ready…',
];

function SetupScreen({ startRunning = false }: { startRunning?: boolean }) {
  const [running, setRunning] = useState(startRunning);
  return (
    <div className="h-screen">
      <EmptyState
        variant="fill"
        layout="split"
        iconSlot={<EmptyStateArt name="filesystems" state={running ? 'working' : 'idle'} />}
        titleSlot={running ? 'Setting up workspaces' : 'Give every environment a file system'}
        descriptionSlot="Persistent file storage your agents, tools and workflows read and write."
        actionSlot={
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" onClick={() => setRunning(true)}>
              Set up workspaces
            </Button>
            <Button iconEnd={<IconArrowUpRight />}>Docs</Button>
          </div>
        }
        statusSlot="Adds a storage bucket to each environment."
        progress={running ? SETUP_STEPS : undefined}
      />
    </div>
  );
}

/** Press the button: the controls fade out together and the setup's steps roll in their place, keeping the height. */
export const SettingUp: Story = {
  parameters: { layout: 'fullscreen' },
  render: () => <SetupScreen />,
};

/** While a setup runs. */
export const SettingUpRunning: Story = {
  parameters: { layout: 'fullscreen' },
  render: () => <SetupScreen startRunning />,
};
