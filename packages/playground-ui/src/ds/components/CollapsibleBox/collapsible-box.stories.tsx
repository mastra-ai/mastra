import type { Meta, StoryObj } from '@storybook/react-vite';
import { CollapsibleBox } from './collapsible-box';
import { useCollapsibleBox } from './use-collapsible-box';
import { Button } from '@/ds/components/Button';
import { Card, CardContent } from '@/ds/components/Card';
import { Txt } from '@/ds/components/Txt';
import { IconExpand45 } from '@/ds/icons/central/IconExpand45';
import { IconMinimize45 } from '@/ds/icons/central/IconMinimize45';

function Demo({ paragraphs, collapsedHeight }: { paragraphs: number; collapsedHeight?: number }) {
  const box = useCollapsibleBox({ collapsedHeight });
  return (
    <div className="flex w-96 flex-col gap-2">
      <div className="flex items-center justify-between">
        <Txt variant="caption" tone="muted">
          Content
        </Txt>
        {(box.isClipped || box.isExpanded) && (
          <Button
            variant="ghost"
            size="sm"
            icon={box.isExpanded ? <IconMinimize45 /> : <IconExpand45 />}
            onClick={box.toggleExpanded}
          >
            {box.isExpanded ? 'Collapse' : 'Expand'}
          </Button>
        )}
      </div>
      <Card>
        <CardContent>
          <CollapsibleBox state={box}>
            {Array.from({ length: paragraphs }, (_, index) => (
              <Txt key={index} as="p" variant="body" className="mb-2">
                Paragraph {index + 1}. The box measures its rendered content and clips it with a fade once it is taller
                than the collapsed height. The expand control is yours to place.
              </Txt>
            ))}
          </CollapsibleBox>
        </CardContent>
      </Card>
    </div>
  );
}

const meta: Meta<typeof Demo> = {
  title: 'Design System/Elements/CollapsibleBox',
  component: Demo,
  parameters: { layout: 'centered' },
};

export default meta;
type Story = StoryObj<typeof Demo>;

export const Overflowing: Story = { args: { paragraphs: 8 } };
export const Fits: Story = { args: { paragraphs: 1 } };
export const CustomHeight: Story = { args: { paragraphs: 8, collapsedHeight: 100 } };

function ExpandButtonDemo() {
  const box = useCollapsibleBox();
  return (
    <Card className="w-96">
      <CardContent>
        <CollapsibleBox state={box} expandLabel="Expand">
          {Array.from({ length: 8 }, (_, index) => (
            <Txt key={index} as="p" variant="body" className="mb-2">
              Paragraph {index + 1}. Click the fade or the button to expand.
            </Txt>
          ))}
        </CollapsibleBox>
      </CardContent>
    </Card>
  );
}

export const WithExpandButton: Story = { render: () => <ExpandButtonDemo /> };
