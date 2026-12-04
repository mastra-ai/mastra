import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useState } from 'react';
import { z } from 'zod/v4';
import { HookDemo } from '../../../../.storybook/fixtures/hooks/hook-demo';
import { Button } from '@/ds/components/Button';
import { SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { useLastKnown } from '@/hooks/use-last-known';

const countSchema = z.number().int().nonnegative();
const storageKey = 'storybook:hooks:last-known:dataset-count';

function useSlowDatasetCount(count: number, delay: number) {
  const [loaded, setLoaded] = useState<number | undefined>(undefined);
  useEffect(() => {
    const timer = setTimeout(() => setLoaded(count), delay);
    return () => clearTimeout(timer);
  }, [count, delay]);
  return loaded;
}

function DatasetsNavItem({ count, delay }: { count: number; delay: number }) {
  const loaded = useSlowDatasetCount(count, delay);
  const datasets = useLastKnown(storageKey, loaded, countSchema);
  const status = loaded === undefined ? (datasets === undefined ? 'Never seen' : 'Last known') : 'Loaded';

  return (
    <div className="flex flex-col gap-2">
      <Txt variant="caption" tone="muted">
        {status}
      </Txt>
      {datasets === undefined ? (
        <SkeletonText className="w-24" />
      ) : datasets > 0 ? (
        <Txt variant="body-sm">Datasets ({datasets})</Txt>
      ) : (
        <Txt variant="body-sm" tone="muted">
          No datasets, so no nav item
        </Txt>
      )}
    </div>
  );
}

function LastKnownDemo({ delay }: { delay: number }) {
  const [mount, setMount] = useState(0);
  const [count, setCount] = useState(3);
  return (
    <HookDemo>
      <DatasetsNavItem key={mount} count={count} delay={delay} />
      <div className="flex gap-2">
        <Button onClick={() => setMount(value => value + 1)}>Reload</Button>
        <Button onClick={() => setCount(value => (value > 0 ? 0 : 3))}>Toggle datasets</Button>
        <Button
          onClick={() => {
            try {
              localStorage.removeItem(storageKey);
            } catch {
              // Storage may be unavailable in this browser.
            }
            setMount(value => value + 1);
          }}
        >
          Forget and reload
        </Button>
      </div>
    </HookDemo>
  );
}

const meta = {
  title: 'Hooks/useLastKnown',
  component: LastKnownDemo,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'The value once it has loaded, else the last value this browser saw for the key, else `undefined` (show a skeleton). Reload to see the last known value render at once while the data loads. Takes a type guard or a zod schema to check what storage returned. Import from `@mastra/playground-ui/hooks/use-last-known`.',
      },
    },
  },
  args: { delay: 1500 },
  argTypes: {
    delay: { control: { type: 'range', min: 200, max: 5000, step: 100 } },
  },
} satisfies Meta<typeof LastKnownDemo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
