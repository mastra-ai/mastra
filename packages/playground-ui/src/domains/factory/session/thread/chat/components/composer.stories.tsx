import type { FactoryUserSession } from '@internal/factory-contract';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, waitFor, within } from 'storybook/test';

import { FactorySession, factorySessionSpies } from '../../../../../../../.storybook/fixtures/factory-session';
import type { FactorySessionProps } from '../../../../../../../.storybook/fixtures/factory-session';
import type { SuspensionPrompt } from '../services/transcript';
import { Composer } from './Composer';
import { StatusLine } from './StatusLine';
import { ModelPicker } from './StatusLine/ModelPicker';
import { TeammateSessionLine } from './TeammateSessionLine';

type SessionState = Omit<FactorySessionProps, 'spies' | 'children'>;

const spies = factorySessionSpies();

function inSession(session: SessionState) {
  return { session };
}

const plan = '1. Add an export route\n2. Stream rows as CSV\n3. Cover both with tests';

/** A `submit_plan` call parked on the person's answer: the composer's next message is feedback on it. */
const planPrompt: SuspensionPrompt = {
  kind: 'suspension',
  id: 'prompt-plan',
  toolCallId: 'call-plan',
  toolName: 'submit_plan',
  args: { title: 'Ledger CSV export', plan },
  suspendPayload: { title: 'Ledger CSV export', plan },
};

/** Priya's session, opened by Dana: Priya keeps the model and the key it runs on. */
const teammateSession: FactoryUserSession = {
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
  capabilities: { recreateSandbox: false, takeOwnership: false, switchModel: false },
};

const screenshot = {
  id: 'pending-image-1',
  data: 'iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAIAAADbtmxLAAAAR0lEQVR42mOoWPAMK3LLO4EV0Vo9w6iDRh006qAR56CBshiX+lEHjTpo1EEjz0GjJfWog0YdNOqg0fbQaNUx6qBRB41wBwEArAlulwwh5z0AAAAASUVORK5CYII=',
  mediaType: 'image/png',
  filename: 'ledger-export.png',
};

const voice = {
  transcribe: async () => ({ text: '' }),
  startLiveSession: async () => {
    throw new Error('Stories record no voice');
  },
};

const meta = {
  title: 'Factory/Session/Composer',
  component: Composer,
  subcomponents: { StatusLine, ModelPicker },
  parameters: { layout: 'padded', ...inSession({}) },
  decorators: [
    (Story, { parameters }) => (
      <FactorySession spies={spies} {...parameters.session}>
        <div className="mx-auto w-full max-w-3xl pt-16">
          <Story />
        </div>
      </FactorySession>
    ),
  ],
} satisfies Meta<typeof Composer>;

export default meta;
type Story = StoryObj<typeof meta>;

function messageBox(canvasElement: HTMLElement) {
  return within(canvasElement).getByRole('textbox', { name: 'Message' });
}

/** A personal session, connected and idle: Enter sends, showing the message before the server has it. */
export const Ready: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = messageBox(canvasElement);
    await expect(input).toHaveAttribute('placeholder', 'Ask Mastra Code');
    await expect(canvas.getByRole('button', { name: 'Send message' })).toBeDisabled();
    await expect(canvas.getByRole('button', { name: 'Session model' })).toBeInTheDocument();

    await userEvent.type(input, 'Add a CSV export to the ledger{Enter}');

    await expect(spies.transcript.localUser).toHaveBeenCalledWith('Add a CSV export to the ledger', false, []);
    await waitFor(() =>
      expect(spies.actions.send).toHaveBeenCalledWith({
        text: 'Add a CSV export to the ledger',
        files: [],
        shownMessageId: 'local-message',
      }),
    );
    await expect(input).toHaveValue('');
  },
};

const agentName = 'Support triage';

/** A managed agent's session asks for the agent by name. */
export const ManagedAgent: Story = {
  parameters: inSession({ host: { composerPlaceholder: `Ask ${agentName}` } }),
  play: async ({ canvasElement }) => {
    await expect(messageBox(canvasElement)).toHaveAttribute('placeholder', `Ask ${agentName}`);
  },
};

/** While the agent runs, Send turns into Abort, and a message steers the run instead of queueing a new one. */
export const Steering: Story = {
  parameters: inSession({ phase: 'working', runtime: { tokensPerSec: 46 } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = messageBox(canvasElement);
    await expect(input).toHaveAttribute('placeholder', 'Steer the agent');

    await userEvent.click(canvas.getByRole('button', { name: 'Abort' }));
    await expect(spies.actions.abort).toHaveBeenCalledOnce();

    await userEvent.type(input, 'Reuse the existing CSV helper');
    await expect(canvas.queryByRole('button', { name: 'Abort' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Enter}');

    await expect(spies.transcript.localUser).toHaveBeenCalledWith('Reuse the existing CSV helper', true);
    await waitFor(() =>
      expect(spies.actions.send).toHaveBeenCalledWith({
        text: 'Reuse the existing CSV helper',
        shownMessageId: 'local-message',
      }),
    );
  },
};

/** A plan waits on the person: what they type rejects it with their feedback. */
export const PlanFeedback: Story = {
  parameters: inSession({ entries: [planPrompt] }),
  play: async ({ canvasElement }) => {
    const input = messageBox(canvasElement);
    await expect(input).toHaveAttribute('placeholder', 'Give feedback on this plan');

    await userEvent.type(input, 'Stream the rows instead of buffering them{Enter}');

    await waitFor(() =>
      expect(spies.actions.respondToSuspension).toHaveBeenCalledWith(
        'call-plan',
        { action: 'rejected', feedback: 'Stream the rows instead of buffering them', title: 'Ledger CSV export', plan },
        { quietWhenEnded: true },
      ),
    );
    await waitFor(() => expect(spies.transcript.resolvePrompt).toHaveBeenCalledWith('prompt-plan'));
    await expect(spies.actions.send).not.toHaveBeenCalled();
  },
};

/** The session's metadata or first messages are still loading: typing works, sending waits. */
export const Initializing: Story = {
  parameters: inSession({ phase: 'initializing', busy: true }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = messageBox(canvasElement);
    await expect(input.getAttribute('placeholder')).toMatch(/^Initializing work session/);

    await userEvent.type(input, 'Add a CSV export');
    const send = canvas.getByRole('button', { name: 'Send message' });
    await expect(send).toBeDisabled();
    await expect(send).toHaveAttribute('title', 'Initializing session…');
  },
};

/** A thread page still connecting: a message goes out once the session is ready. */
export const ConnectingThread: Story = {
  parameters: inSession({ connection: 'connecting' }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('status')).toHaveTextContent('Connecting…');

    await userEvent.type(messageBox(canvasElement), 'Add a CSV export{Enter}');
    await waitFor(() =>
      expect(spies.actions.send).toHaveBeenCalledWith({
        text: 'Add a CSV export',
        files: [],
        shownMessageId: 'local-message',
      }),
    );
  },
};

/** A drop that outlasts two seconds shows above the composer; the draft stays, sending waits. */
export const Reconnecting: Story = {
  parameters: inSession({ connection: 'reconnecting' }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await waitFor(() => expect(canvas.getByText('Reconnecting…')).toBeVisible(), { timeout: 4000 });

    await userEvent.type(messageBox(canvasElement), 'Add a CSV export');
    const send = canvas.getByRole('button', { name: 'Send message' });
    await expect(send).toBeDisabled();
    await expect(send).toHaveAttribute('title', 'You can send once reconnected');
  },
};

export const ConnectionLost: Story = {
  parameters: inSession({ connection: 'error' }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('Connection lost. Check the server and reload to reconnect.')).toBeVisible();

    await userEvent.type(messageBox(canvasElement), 'Add a CSV export');
    await expect(canvas.getByRole('button', { name: 'Send message' })).toBeDisabled();
  },
};

/** `/` lists the session's commands; picking one fills it in, Enter runs it, and its answer lands in the transcript. */
export const SlashCommands: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const input = messageBox(canvasElement);

    await userEvent.type(input, '/');
    const commands = await canvas.findByRole('listbox', { name: 'Slash commands' });
    for (const name of ['/model', '/goal', '/follow-up', '/think', '/help']) {
      await expect(within(commands).getByRole('option', { name: new RegExp(`^${name}(\\s|$)`) })).toBeInTheDocument();
    }

    await userEvent.type(input, 'cost');
    await userEvent.click(within(commands).getByRole('option', { name: /^\/cost(\s|$)/ }));
    await expect(input).toHaveValue('/cost ');
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(spies.transcript.pushNotice).toHaveBeenCalledWith('No token usage recorded yet.'));
    await expect(spies.actions.send).not.toHaveBeenCalled();
  },
};

/** A pasted or dropped image waits in the composer; it can go out on its own. */
export const WithImages: Story = {
  parameters: inSession({ initialImages: [screenshot] }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('button', { name: 'Preview ledger-export.png' })).toBeVisible();
    await expect(canvas.getByRole('button', { name: 'Remove ledger-export.png' })).toBeEnabled();
    await expect(canvas.getByRole('button', { name: 'Send message' })).toBeEnabled();
  },
};

/** Images ride with the next message and leave the composer with it. */
export const SendingImages: Story = {
  parameters: inSession({ initialImages: [screenshot] }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(messageBox(canvasElement), 'The totals row is misaligned{Enter}');

    const files = [{ data: screenshot.data, mediaType: 'image/png', filename: 'ledger-export.png' }];
    await waitFor(() =>
      expect(spies.actions.send).toHaveBeenCalledWith({
        text: 'The totals row is misaligned',
        files,
        shownMessageId: 'local-message',
      }),
    );
    await expect(canvas.queryByRole('button', { name: 'Preview ledger-export.png' })).not.toBeInTheDocument();
  },
};

/** The new-session page: the first message starts the session and opens its thread. */
export const NewSessionDraft: Story = {
  parameters: inSession({
    host: { routeKind: 'user-draft', threadId: undefined, draftSessionId: 'draft-ledger' },
    session: { sessionId: 'draft-ledger', draftSessionId: 'draft-ledger', sessionEnabled: false },
    connection: 'connecting',
  }),
  play: async ({ canvasElement }) => {
    await userEvent.type(messageBox(canvasElement), 'Add a CSV export to the ledger{Enter}');
    await waitFor(() =>
      expect(spies.navigate).toHaveBeenCalledWith(
        '/user/threads/draft-ledger',
        expect.objectContaining({ replace: true }),
      ),
    );
    await expect(spies.actions.send).not.toHaveBeenCalled();
  },
};

/** The model menu lists the provider's models, with the session's thinking level under them; a pick switches the session. */
export const PickModel: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Session model' }));
    const menu = within(await within(canvasElement.ownerDocument.body).findByRole('dialog'));
    await expect(menu.getByRole('group', { name: 'Thinking: Medium (Personal default)' })).toBeInTheDocument();
    await expect(menu.getByRole('option', { name: 'Claude Sonnet 4.5' })).toHaveAttribute('aria-selected', 'true');

    await userEvent.click(menu.getByRole('option', { name: 'Claude Haiku 4.5' }));
    await waitFor(() =>
      expect(spies.selectModel).toHaveBeenCalledWith({
        kind: 'model',
        modelId: 'anthropic/claude-haiku-4-5',
        thinkingLevel: undefined,
      }),
    );
  },
};

/** Steering a teammate's session: their model and key stay, and the line under the composer says whose it is. */
export const TeammateSession: Story = {
  args: { statusLead: <TeammateSessionLine /> },
  parameters: inSession({
    session: {
      owner: { id: 'user-priya', name: 'Priya Shah' },
      modelLockedReason: 'Only Priya Shah can change this session’s model or thinking level.',
    },
    hostData: { userSession: teammateSession },
  }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText('You’re steering Priya Shah’s session')).toBeVisible();
    const model = canvas.getByRole('button', { name: /^Session model: Claude Sonnet 4\.5\. Thinking: Medium/ });
    await expect(model).toHaveAttribute('aria-disabled', 'true');
  },
};

/** The session's model isn't known yet. */
export const ModelLoading: Story = {
  parameters: inSession({ models: { activeModelId: undefined, isLoading: true } }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('status', { name: 'Loading model' })).toBeInTheDocument();
  },
};

export const ModelUnavailable: Story = {
  parameters: inSession({
    models: { activeModelId: undefined, error: new Error('The session’s model settings could not be read.') },
  }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByLabelText('Model unavailable')).toHaveAttribute(
      'title',
      'The session’s model settings could not be read.',
    );
  },
};

/** No provider offers the session's model: the trigger says so, and its menu still picks another. */
export const ModelNotConfigured: Story = {
  parameters: inSession({ models: { activeModelId: 'mistral/mistral-large' } }),
  play: async ({ canvasElement }) => {
    const model = within(canvasElement).getByRole('button', {
      name: 'Session model, Mistral Large is not configured',
    });
    await expect(model).toBeEnabled();
  },
};

/** The session isn't ready yet: the trigger keeps its place and look, disabled. */
export const ModelBeforeSessionReady: Story = {
  parameters: inSession({
    connection: 'connecting',
    session: { sessionEnabled: false },
    models: { activeModelId: 'mistral/mistral-large' },
  }),
  play: async ({ canvasElement }) => {
    const model = within(canvasElement).getByRole('button', { name: /once the session is ready\.$/ });
    await expect(model).toHaveAttribute('aria-disabled', 'true');
  },
};

/** No provider is connected, so there is no model to pick. */
export const NoModels: Story = {
  parameters: inSession({
    models: {
      activeModelId: 'openai/gpt-4o-mini',
      catalog: { modelScope: 'user', projectModelScope: 'user', models: [] },
    },
    hostData: { voice: { ...voice, needsSetup: true } },
  }),
  play: async ({ canvasElement }) => {
    const model = within(canvasElement).getByRole('button', { name: /^Session model, GPT-4o Mini is not configured/ });
    await expect(model).toHaveAttribute('aria-disabled', 'true');
  },
};

/** An organization's Factory with no credential links to where one is added. */
export const NeedsOrganizationCredential: Story = {
  parameters: inSession({
    models: {
      activeModelId: 'openai/gpt-4o-mini',
      catalog: { modelScope: 'factory', projectModelScope: 'factory', models: [] },
    },
  }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('link', { name: 'needs an organization credential' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
  },
};

export const ModelListUnavailable: Story = {
  parameters: inSession({
    models: {
      catalog: {
        modelScope: 'user',
        projectModelScope: 'user',
        models: undefined,
        modelsError: new Error('The model list could not be read.'),
      },
    },
  }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByLabelText('Claude Sonnet 4.5: model list unavailable')).toHaveAttribute(
      'title',
      'The model list could not be read.',
    );
  },
};

/** The picked model failed, so the run fell back to another; the trigger names the one that ran. */
export const ModelFallback: Story = {
  parameters: inSession({ models: { fallbackModelId: 'anthropic/claude-haiku-4-5' } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('img', { name: 'Fallback: Claude Sonnet 4.5 unavailable' })).toBeInTheDocument();
    await expect(canvas.getByText('Claude Haiku 4.5')).toBeVisible();
  },
};

/** The project has no voice model, so the microphone links to settings. */
export const VoiceNeedsSetup: Story = {
  parameters: inSession({ hostData: { voice: { ...voice, needsSetup: true } } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: 'Set up voice input in settings' }));
    await expect(spies.navigate).toHaveBeenCalledWith('/settings/models#voice-input', { returnHere: true });
  },
};

export const Voice: Story = {
  parameters: inSession({ hostData: { voice: { ...voice, needsSetup: false } } }),
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole('button', { name: 'Dictate' })).toBeEnabled();
  },
};
