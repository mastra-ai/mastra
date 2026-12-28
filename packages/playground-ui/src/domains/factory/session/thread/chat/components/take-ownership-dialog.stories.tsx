import type { FactoryUserSession } from '@mastra/client-js';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import {
  FactorySession,
  factorySessionSpies,
  sessionModels,
} from '../../../../../../../.storybook/fixtures/factory-session';
import { TakeOwnershipDialog } from './TakeOwnershipDialog';
import { TeammateSessionLine } from './TeammateSessionLine';

const spies = factorySessionSpies();
const takeOwnership = fn(async () => undefined);

/** Priya's session, opened by Dana. */
const session: FactoryUserSession = {
  id: 'session-ledger-export',
  sessionId: 'session-ledger-export',
  projectRepositoryId: 'repo-ledger',
  orgId: 'org-acme',
  userId: 'user-priya',
  owner: { id: 'user-priya', name: 'Priya Shah' },
  visibility: 'org',
  title: 'Ledger CSV export',
  branch: 'priya/ledger-export',
  baseBranch: 'main',
  sandboxId: null,
  sandboxWorkdir: null,
  materializedAt: null,
  createdAt: '2026-12-18T09:12:00.000Z',
  updatedAt: '2026-12-18T09:40:00.000Z',
  capabilities: { recreateSandbox: false, takeOwnership: true, switchModel: false },
};

const meta = {
  title: 'Factory/Session/Take Ownership',
  component: TakeOwnershipDialog,
  args: { session, takeOwnership },
  render: () => <TeammateSessionLine />,
  decorators: [
    (Story, { args, parameters }) => (
      <FactorySession
        spies={spies}
        phase={parameters.phase}
        hostData={{ userSession: args.session, takeSessionOwnership: args.takeOwnership }}
        models={{
          catalog: {
            modelScope: 'user',
            projectModelScope: 'user',
            models: sessionModels,
            viewerModels: sessionModels,
            ...parameters.catalog,
          },
        }}
      >
        <div className="mx-auto w-full max-w-3xl p-4">
          <Story />
        </div>
      </FactorySession>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      story: { inline: false, height: '360px' },
      description: {
        component:
          "Under the composer of a teammate's session. Taking it changes whose key pays, so the dialog says who will, on which model, before the person confirms.",
      },
    },
  },
} satisfies Meta<typeof TakeOwnershipDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

const openDialog = async (canvasElement: HTMLElement) => {
  await userEvent.click(within(canvasElement).getByRole('button', { name: 'Take ownership' }));
  const body = within(canvasElement.ownerDocument.body);
  return within(await body.findByRole('alertdialog', { name: 'Take Priya Shah’s session?' }));
};

/** The viewer's own key pays from their next message. */
export const YouPay: Story = {
  play: async ({ canvasElement }) => {
    const dialog = await openDialog(canvasElement);
    await waitFor(() => expect(dialog.getByText(/Your Anthropic API key pays from your next message/)).toBeVisible());
  },
};

/** The agent is working, and taking the session stops it. */
export const StopsTheRun: Story = {
  parameters: { phase: 'working' },
  play: async ({ canvasElement }) => {
    const dialog = await openDialog(canvasElement);
    await waitFor(() => expect(dialog.getByText(/The running agent stops/)).toBeVisible());
  },
};

export const OrganizationPays: Story = {
  parameters: {
    catalog: {
      viewerModels: sessionModels.map(model => ({ ...model, credentialHolder: 'organization' as const })),
    },
  },
  play: async ({ canvasElement }) => {
    const dialog = await openDialog(canvasElement);
    await waitFor(() => expect(dialog.getByText(/The organization’s Anthropic API key keeps paying/)).toBeVisible());
  },
};

export const FactoryPays: Story = {
  parameters: { catalog: { modelScope: 'factory' } },
  play: async ({ canvasElement }) => {
    const dialog = await openDialog(canvasElement);
    await waitFor(() => expect(dialog.getByText(/The Factory keeps paying/)).toBeVisible());
  },
};

/** The viewer has no key for the model, so the dialog links to where they can add one. */
export const NoConnection: Story = {
  parameters: { catalog: { viewerModels: [] } },
  play: async ({ canvasElement }) => {
    const dialog = await openDialog(canvasElement);
    await waitFor(() => expect(dialog.getByText(/You have no Anthropic connection/)).toBeVisible());
  },
};

/** Confirming names the owner the person saw, so a session that changed hands meanwhile stays put. */
export const Confirmed: Story = {
  play: async ({ canvasElement }) => {
    const dialog = await openDialog(canvasElement);
    await userEvent.click(dialog.getByRole('button', { name: 'Take ownership' }));
    await expect(takeOwnership).toHaveBeenCalledWith({
      sessionId: 'session-ledger-export',
      expectedOwnerId: 'user-priya',
    });
  },
};
