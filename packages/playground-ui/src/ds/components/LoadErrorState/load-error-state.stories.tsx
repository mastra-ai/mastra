import type { Meta, StoryObj } from '@storybook/react-vite';
import { LoadErrorState } from './load-error-state';

function httpError(status: number, body?: string) {
  return Object.assign(new Error(`HTTP error! status: ${status}${body ? ` - ${body}` : ''}`), { status });
}

const meta: Meta<typeof LoadErrorState> = {
  title: 'Design System/Feedback/LoadErrorState',
  component: LoadErrorState,
  parameters: { layout: 'fullscreen' },
  args: { title: 'Couldn’t load workflows', onRetry: () => {}, resource: 'workflows' },
  decorators: [
    Story => (
      <div className="h-screen">
        <Story />
      </div>
    ),
  ],
};

export default meta;
type Story = StoryObj<typeof LoadErrorState>;

export const ServerError: Story = { args: { error: httpError(502) } };

export const WithProductArt: Story = {
  args: { title: 'Couldn’t load prompts', error: httpError(500), art: 'prompts' },
};

export const ServerReason: Story = { args: { error: httpError(500, '{"error":"Storage is not configured"}') } };

export const Offline: Story = { args: { error: new TypeError('Failed to fetch') } };

export const NoAccess: Story = { args: { error: httpError(403) } };

export const RateLimited: Story = { args: { error: httpError(429) } };

export const Inline: Story = { args: { error: httpError(502), variant: 'inline' } };
