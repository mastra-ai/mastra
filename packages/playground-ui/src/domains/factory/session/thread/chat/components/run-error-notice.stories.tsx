import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, waitFor, within } from 'storybook/test';

import {
  FactorySession,
  factorySessionSpies,
  sessionModels,
} from '../../../../../../../.storybook/fixtures/factory-session';
import type { FactorySessionProps } from '../../../../../../../.storybook/fixtures/factory-session';
import { RunErrorNotice } from './RunErrorNotice';
import { GatewayCreditsProvider } from '@/domains/llm/gateway-credits';

type SessionState = Omit<FactorySessionProps, 'spies' | 'children' | 'entries'>;

const spies = factorySessionSpies();
const onAddCredits = fn();
const inSession = (session: SessionState) => ({ session });

const modelId = 'claude-sonnet-4-5';

const meta = {
  title: 'Factory/Session/Run Error',
  component: RunErrorNotice,
  args: {
    entryId: 'run-error',
    error: { name: 'AI_APICallError', message: 'Overloaded', statusCode: 529, modelId },
  },
  decorators: [
    (Story, { args, parameters }) => (
      <FactorySession
        spies={spies}
        entries={[{ kind: 'notice', id: args.entryId, level: 'error', text: args.error.message, error: args.error }]}
        {...parameters.session}
      >
        <GatewayCreditsProvider credits={{ outOfCredits: true, onAddCredits }}>
          <div className="mx-auto w-full max-w-3xl p-4">
            <Story />
          </div>
        </GatewayCreditsProvider>
      </FactorySession>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          "Why a session's run stopped, in words the person can act on, with only the actions that can fix it. The error itself stays one click away, ready to copy.",
      },
    },
  },
} satisfies Meta<typeof RunErrorNotice>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Trying again may be enough. Only the thread's last failure offers it. */
export const ProviderUnavailable: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByRole('button', { name: /Change model/ })).toBeVisible());
    await userEvent.click(canvas.getByRole('button', { name: 'Continue' }));
    await waitFor(() =>
      expect(spies.actions.send).toHaveBeenCalledWith({
        text: 'Continue from where you stopped.',
        shownMessageId: 'local-message',
      }),
    );
  },
};

export const RateLimited: Story = {
  args: { error: { name: 'AI_APICallError', message: 'Rate limit reached', statusCode: 429, modelId } },
};

/** The error names the credential the run used, and links to where it is set. */
export const CredentialRejected: Story = {
  args: { error: { name: 'AI_APICallError', message: 'invalid x-api-key', statusCode: 401, modelId } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText(/Runs on Anthropic API key/)).toBeVisible());
    await expect(canvas.getByRole('link', { name: 'Review credentials' })).toHaveAttribute(
      'href',
      expect.stringContaining('/settings/models'),
    );
  },
};

/** The session runs on its owner's key, so only they can fix it. */
export const TeammateCredentialRejected: Story = {
  args: CredentialRejected.args,
  parameters: inSession({
    session: { owner: { id: 'user-priya', name: 'Priya Shah' }, modelLockedReason: 'Priya Shah picks the model' },
    models: { catalog: { modelScope: 'user', projectModelScope: 'user', models: sessionModels } },
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText('Priya Shah needs to reconnect')).toBeVisible());
    await expect(canvas.queryByRole('link', { name: 'Review credentials' })).not.toBeInTheDocument();
  },
};

export const OutOfGatewayCredits: Story = {
  args: {
    error: {
      name: 'AI_APICallError',
      message: 'Insufficient credits',
      statusCode: 402,
      modelId: 'mastra/anthropic/claude-sonnet-4-5',
    },
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Add credits' }));
    await expect(onAddCredits).toHaveBeenCalledOnce();
  },
};

/** The conversation no longer fits the model. */
export const ConversationTooLong: Story = {
  args: {
    error: {
      name: 'AI_APICallError',
      message: 'prompt is too long: 214000 tokens > 200000 maximum',
      statusCode: 400,
      modelId,
    },
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'New session' }));
    await expect(spies.navigate).toHaveBeenCalledWith('/user/new');
  },
};

/** The model that writes the agent's memory failed, not the session's, so the fix is in Memory settings. */
export const MemoryModelUnavailable: Story = {
  args: {
    error: {
      name: 'Error',
      message: 'Observational memory buffered observation failed: Overloaded',
      statusCode: 529,
      modelId: 'claude-haiku-4-5',
    },
  },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('link', { name: 'Change memory model' })).toHaveAttribute(
      'href',
      '/settings/memory',
    );
  },
};

/** The whole error, with the session it happened in. */
export const Details: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Error details' }));
    const dialog = await within(canvasElement.ownerDocument.body).findByRole('dialog', { name: 'Error details' });
    await waitFor(() => expect(dialog).toHaveTextContent('session-ledger-export'));
  },
};
