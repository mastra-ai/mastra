import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { ObservationMarkerBadge } from './observation-marker-badge';

const meta = {
  title: 'AI/Tools/Badges/Observation Marker Badge',
  component: ObservationMarkerBadge,
  args: { toolName: 'mastra-memory-om-observation' },
  decorators: [
    Story => (
      <div className="w-full max-w-3xl p-4">
        <Story />
      </div>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          'The marker observational memory leaves in a Studio thread when it observes or reflects (`ToolCard`’s `observation` kind), from its `omData`.',
      },
    },
  },
} satisfies Meta<typeof ObservationMarkerBadge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Observing: Story = {
  args: { omData: { _state: 'loading', cycleId: 'cycle-0', operationType: 'observation', tokensToObserve: 1800 } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Observing')).toBeVisible();
  },
};

export const ObservedWithExtractions: Story = {
  args: {
    omData: {
      _state: 'complete',
      cycleId: 'cycle-1',
      operationType: 'observation',
      completedAt: '2026-05-29T00:00:00.000Z',
      tokensObserved: 1200,
      observationTokens: 300,
      extractedValues: { customer: 'Acme Corp', refund: { orderId: 'ord_8812', amount: 720 } },
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /extractions.*2 extracted/i }));
    await expect(canvas.getByText('customer')).toBeVisible();
    await expect(canvas.getByText('Acme Corp')).toBeVisible();
    await expect(canvas.getByText(/"orderId": "ord_8812"/)).toBeVisible();
  },
};

export const ReflectionBufferedWithFailures: Story = {
  args: {
    omData: {
      _state: 'buffering-complete',
      cycleId: 'cycle-2',
      operationType: 'reflection',
      completedAt: '2026-05-29T00:00:00.000Z',
      tokensBuffered: 1600,
      bufferedTokens: 400,
      extractionFailures: [{ slug: 'refund', error: 'Expected object, received string' }],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /extractions.*1 failed/i }));
    await expect(canvas.getByText('Expected object, received string')).toBeVisible();
  },
};

/** A failed reflection opens on its own with the error. */
export const ReflectionFailed: Story = {
  args: { omData: { _state: 'failed', cycleId: 'cycle-3', operationType: 'reflection', error: 'Model timed out' } },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByText('Model timed out')).toBeVisible();
  },
};
