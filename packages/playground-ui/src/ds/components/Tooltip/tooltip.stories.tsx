import type { Meta, StoryObj } from '@storybook/react-vite';
import { Badge } from '../Badge';
import { Button } from '../Button';
import { Txt } from '../Txt';
import { InfoTooltip } from './info-tooltip';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './tooltip';
import { ShortcutHint } from '@/ds/components/Kbd/shortcut-hint';
import { IconCircleInfo } from '@/ds/icons/central/IconCircleInfo';
import { IconFloppyDisk1 } from '@/ds/icons/central/IconFloppyDisk1';
import { cn } from '@/lib/utils';

const meta: Meta<typeof Tooltip> = {
  title: 'Design System/Elements/Tooltip',
  component: Tooltip,
  decorators: [
    Story => (
      <TooltipProvider>
        <Story />
      </TooltipProvider>
    ),
  ],
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Tooltip>;

export const Default: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button>Hover me</Button>
      </TooltipTrigger>
      <TooltipContent>This is a tooltip</TooltipContent>
    </Tooltip>
  ),
};

export const WithKeyboardShortcut: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="icon-md" aria-label="Save changes">
          <IconFloppyDisk1 />
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        <ShortcutHint label="Save changes" shortcut="S" />
      </TooltipContent>
    </Tooltip>
  ),
};

export const WithIcon: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger asChild>
        <button className="rounded p-1 hover:bg-fill-subtle" aria-label="More information">
          <IconCircleInfo tone="muted" className="size-4" />
        </button>
      </TooltipTrigger>
      <TooltipContent>More information</TooltipContent>
    </Tooltip>
  ),
};

export const InfoTooltipDefault: Story = {
  render: () => (
    <div className="flex items-center gap-1">
      <span className="text-label text-foreground">Version</span>
      <InfoTooltip aria-label="Version information" side="bottom" align="start">
        Each save creates a version you can switch back to.
      </InfoTooltip>
    </div>
  ),
};

export const InfoTooltipRichContent: Story = {
  render: () => (
    <InfoTooltip aria-label="What is trace intelligence?" variant="rich">
      <p>Every trace is analyzed for signals, and similar traces are clustered into themes.</p>
      <p className="text-muted-foreground">Snapshots show how themes appear, grow, and fade.</p>
    </InfoTooltip>
  ),
};

const illustrativeTraffic = [
  { runs: 100, failures: 5 },
  { runs: 100, failures: 5 },
  { runs: 100, failures: 85 },
];
const errorRates = illustrativeTraffic.map(member => member.failures / member.runs);
const threshold = 0.5;
const combinedRate =
  illustrativeTraffic.reduce((sum, member) => sum + member.failures, 0) /
  illustrativeTraffic.reduce((sum, member) => sum + member.runs, 0);

const Members = () => (
  <span className="flex gap-1">
    {errorRates.map((rate, index) => (
      <span
        key={index}
        className={cn('size-2.5 rounded-full', rate > threshold ? 'bg-destructive-indicator' : 'bg-success-indicator')}
      />
    ))}
  </span>
);

const Level = ({ rate }: { rate: number }) => (
  <span className="relative flex h-10 w-2.5">
    <span className="flex w-full items-end overflow-hidden rounded-xs bg-border">
      <span
        className={cn('w-full', rate > threshold ? 'bg-destructive-indicator' : 'bg-muted-foreground')}
        style={{ height: `${rate * 100}%` }}
      />
    </span>
    <span className="absolute -inset-x-1 border-t-2 border-foreground" style={{ bottom: `${threshold * 100}%` }} />
  </span>
);

export const InfoTooltipIllustrated: Story = {
  render: () => (
    <div className="flex items-center gap-1">
      <span className="text-label text-foreground">Alert for</span>
      <InfoTooltip aria-label="About alerting for each" variant="illustrated">
        <InfoTooltip.Panel title="All traffic" caption="One failing server can be hidden by healthy ones.">
          <Members />
          <Level rate={combinedRate} />
        </InfoTooltip.Panel>
        <InfoTooltip.Panel title="Each server" caption="The failing server gets its own alert.">
          <Members />
          <span className="flex gap-1">
            {errorRates.map((rate, index) => (
              <Level key={index} rate={rate} />
            ))}
          </span>
        </InfoTooltip.Panel>
      </InfoTooltip>
    </div>
  ),
};

export const InfoTooltipIllustratedAtEdge: Story = {
  parameters: { layout: 'fullscreen' },
  render: () => (
    <div className="flex items-center gap-1 p-2">
      <span className="text-label text-foreground">Alert for a long noun like evaluation scorer</span>
      <InfoTooltip aria-label="About alerting for each evaluation scorer" variant="illustrated">
        <InfoTooltip.Panel
          title="All traffic"
          caption="One failing evaluation scorer can be hidden by many healthy evaluation scorers."
        >
          <Members />
          <Level rate={combinedRate} />
        </InfoTooltip.Panel>
        <InfoTooltip.Panel title="Each evaluation scorer" caption="The failing evaluation scorer gets its own alert.">
          <Members />
          <span className="flex gap-1">
            {errorRates.map((rate, index) => (
              <Level key={index} rate={rate} />
            ))}
          </span>
        </InfoTooltip.Panel>
      </InfoTooltip>
    </div>
  ),
};

export const UsingRenderProp: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger render={<Button>Render prop</Button>} />
      <TooltipContent>
        Uses Base UI&apos;s native <code>render</code> prop instead of <code>asChild</code>.
      </TooltipContent>
    </Tooltip>
  ),
};

/** `term` marks a word in running text that has more behind it, with the dotted underline a HoverCard term has. */
export const Term: Story = {
  render: () => (
    <Txt variant="caption" tone="muted" className="max-w-xs">
      Blocks are combined in order to form the system prompt. You can{' '}
      <Tooltip>
        <TooltipTrigger term className="inline">
          use variables
        </TooltipTrigger>
        <TooltipContent side="bottom">Variables are filled in from the request context.</TooltipContent>
      </Tooltip>{' '}
      in any block.
    </Txt>
  ),
};

/** `focusable` puts a trigger that isn't a control (a badge, a status, an icon) in the tab order, with a focus ring. */
export const Focusable: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger focusable render={<span />} role="note" aria-label="Dynamic workflow">
        <Badge variant="blue">Dynamic</Badge>
      </TooltipTrigger>
      <TooltipContent>Registered via the dynamic-workflows API and saved in storage</TooltipContent>
    </Tooltip>
  ),
};

export const AllSides: Story = {
  render: () => (
    <div className="grid grid-cols-2 gap-8 p-12">
      {(
        [
          ['top', 'Top'],
          ['right', 'Right'],
          ['bottom', 'Bottom'],
          ['left', 'Left'],
        ] as const
      ).map(([side, label]) => (
        <Tooltip key={side}>
          <TooltipTrigger asChild>
            <Button>{label}</Button>
          </TooltipTrigger>
          <TooltipContent side={side}>Tooltip on {side}</TooltipContent>
        </Tooltip>
      ))}
    </div>
  ),
};

export const TopSide: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button>Top tooltip</Button>
      </TooltipTrigger>
      <TooltipContent side="top">Tooltip on top</TooltipContent>
    </Tooltip>
  ),
};

export const RightSide: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button>Right tooltip</Button>
      </TooltipTrigger>
      <TooltipContent side="right">Tooltip on right</TooltipContent>
    </Tooltip>
  ),
};

export const BottomSide: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button>Bottom tooltip</Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">Tooltip on bottom</TooltipContent>
    </Tooltip>
  ),
};

export const LeftSide: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button>Left tooltip</Button>
      </TooltipTrigger>
      <TooltipContent side="left">Tooltip on left</TooltipContent>
    </Tooltip>
  ),
};

export const LongContent: Story = {
  render: () => (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button>Hover for details</Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-50">
        This is a longer tooltip that contains more detailed information about the element.
      </TooltipContent>
    </Tooltip>
  ),
};
