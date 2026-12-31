import type { Meta, StoryObj } from '@storybook/react-vite';
import { HookDemo } from '../../../../.storybook/fixtures/hooks/hook-demo';
import { Button } from '@/ds/components/Button';
import { Txt } from '@/ds/components/Txt';
import { usePendingAction } from '@/hooks/use-pending-action';

type Outcome = 'succeed' | 'fail';

const settleAfter = (delay: number, outcome: Outcome) =>
  new Promise<void>((resolve, reject) =>
    setTimeout(() => (outcome === 'succeed' ? resolve() : reject(new Error('Save failed'))), delay),
  );

function PendingActionDemo({ delay, outcome }: { delay: number; outcome: Outcome }) {
  const save = usePendingAction(() => settleAfter(delay, outcome));
  const status = save.isRunning ? 'Saving…' : save.failed ? 'The last save failed' : 'Idle';
  return (
    <HookDemo>
      <Button disabled={save.isRunning} onClick={() => void save.run()}>
        Save
      </Button>
      <Txt role="status">{status}</Txt>
    </HookDemo>
  );
}

const meta = {
  title: 'Hooks/usePendingAction',
  component: PendingActionDemo,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'Runs an action that returns a promise and tracks it: running until it settles, failed when it rejected. Lets a component show the pending and failure state of a host callback without a loading prop. Import from `@mastra/playground-ui/hooks/use-pending-action`.',
      },
    },
  },
  args: { delay: 1000, outcome: 'succeed' },
  argTypes: {
    delay: { control: { type: 'range', min: 200, max: 3000, step: 100 } },
    outcome: { control: { type: 'inline-radio' }, options: ['succeed', 'fail'] },
  },
} satisfies Meta<typeof PendingActionDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Failing: Story = { args: { outcome: 'fail' } };
