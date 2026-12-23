import type { Meta, StoryObj } from '@storybook/react-vite';
import { Button } from '../Button';
import { Card, CardInset } from '../Card';
import { DisclosureChevron } from '../DisclosureChevron';
import { Meter } from '../Meter';
import { ScrollArea } from '../ScrollArea';
import { Table } from '../Table';
import { Txt } from '../Txt';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './collapsible';
import { IconArrowUpRight } from '@/ds/icons/central/IconArrowUpRight';
import { SettingsContainer } from '@/ds/new/settings';

const meta: Meta<typeof Collapsible> = {
  title: 'Design System/Layout/Collapsible',
  component: Collapsible,
  parameters: {
    layout: 'centered',
  },
};

export default meta;
type Story = StoryObj<typeof Collapsible>;

export const Default: Story = {
  render: () => (
    <Collapsible className="w-[350px]">
      <CollapsibleTrigger asChild>
        <Button align="start" iconEnd={<DisclosureChevron />} className="w-full">
          Click to expand
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent gap="field">
        <CardInset>
          <p className="text-body text-foreground">This is the collapsible content. It can contain any elements.</p>
        </CardInset>
      </CollapsibleContent>
    </Collapsible>
  ),
};

export const DefaultOpen: Story = {
  render: () => (
    <Collapsible defaultOpen className="w-[350px]">
      <CollapsibleTrigger asChild>
        <Button align="start" iconEnd={<DisclosureChevron />} className="w-full">
          Section title
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent gap="field">
        <CardInset>
          <p className="text-body text-foreground">This section is open by default.</p>
        </CardInset>
      </CollapsibleContent>
    </Collapsible>
  ),
};

export const SettingsSection: Story = {
  render: () => (
    <div className="w-100 space-y-2">
      <Collapsible>
        <CollapsibleTrigger variant="subheading" tone="ink">
          Advanced settings
          <DisclosureChevron className="ml-auto size-4" />
        </CollapsibleTrigger>
        <CollapsibleContent gap="field">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <span className="text-body text-foreground">Debug mode</span>
              <span className="text-body text-muted-foreground">Disabled</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-body text-foreground">Verbose logging</span>
              <span className="text-body text-muted-foreground">Off</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-body text-foreground">Cache timeout</span>
              <span className="text-body text-muted-foreground">300s</span>
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  ),
};

export const MultipleCollapsibles: Story = {
  render: () => (
    <div className="w-[350px] space-y-2">
      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" align="start" iconEnd={<DisclosureChevron />} className="w-full">
            Section 1
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <p className="p-2 text-body text-foreground">Content for section 1</p>
        </CollapsibleContent>
      </Collapsible>
      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" align="start" iconEnd={<DisclosureChevron />} className="w-full">
            Section 2
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <p className="p-2 text-body text-foreground">Content for section 2</p>
        </CollapsibleContent>
      </Collapsible>
      <Collapsible>
        <CollapsibleTrigger asChild>
          <Button variant="ghost" align="start" iconEnd={<DisclosureChevron />} className="w-full">
            Section 3
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <p className="p-2 text-body text-foreground">Content for section 3</p>
        </CollapsibleContent>
      </Collapsible>
    </div>
  ),
};

export const FillsConstrainedPanel: Story = {
  render: () => (
    <Collapsible defaultOpen render={<Card />} className="h-64 w-[350px]">
      <CollapsibleTrigger variant="subheading" tone="ink" inset="md">
        Recent runs
        <DisclosureChevron className="ml-auto size-4" />
      </CollapsibleTrigger>
      <CollapsibleContent fill divided>
        <ScrollArea className="min-h-0 flex-1">
          <ul className="divide-y divide-border">
            {Array.from({ length: 20 }, (_, index) => (
              <li key={index} className="px-4 py-2 text-body text-foreground">
                Run {index + 1}
              </li>
            ))}
          </ul>
        </ScrollArea>
      </CollapsibleContent>
    </Collapsible>
  ),
};

type ProjectUsage = { name: string; kind?: string; used: string; share: string };

type AllowanceUsage = {
  name: string;
  noun: string;
  value: number;
  max: number;
  unit: string;
  overNote?: string;
  overage?: string;
  projects: ProjectUsage[];
};

const ALLOWANCES: AllowanceUsage[] = [
  {
    name: 'Memory',
    noun: 'memory',
    value: 148,
    max: 360,
    unit: 'GB-hours',
    projects: [
      { name: 'research-workflows', kind: 'Serverless', used: '112 GB-hours', share: '76%' },
      { name: 'Sandboxes', used: '36 GB-hours', share: '24%' },
    ],
  },
  {
    name: 'vCPU',
    noun: 'vCPU',
    value: 112,
    max: 100,
    unit: 'vCPU-hours',
    overNote: '12 over, at $0.10 / vCPU-hour',
    overage: '$1.20',
    projects: [
      { name: 'research-workflows', kind: 'Serverless', used: '88 vCPU-hours', share: '79%' },
      { name: 'Sandboxes', used: '24 vCPU-hours', share: '21%' },
    ],
  },
  {
    name: 'Egress',
    noun: 'egress',
    value: 3.4,
    max: 10,
    unit: 'GB',
    projects: [
      { name: 'support-agent', kind: 'Small', used: '2.6 GB', share: '76%' },
      { name: 'research-workflows', kind: 'Serverless', used: '0.8 GB', share: '24%' },
    ],
  },
];

function AllowanceRow({ allowance }: { allowance: AllowanceUsage }) {
  const { name, noun, value, max, unit, overNote, overage, projects } = allowance;
  const valueClassName = value > max ? 'text-destructive-indicator' : 'text-foreground';
  return (
    <Collapsible>
      <CollapsibleTrigger inset="lg">
        <span className="flex min-w-0 flex-1 items-baseline gap-4">
          <Txt as="span" variant="label" tone="ink" className="w-32 shrink-0">
            {name}
          </Txt>
          <span className="flex min-w-0 flex-1 flex-col gap-2">
            <span className="flex items-baseline gap-3">
              <Txt as="span" variant="body-sm" tone="muted" numeric>
                <span className={valueClassName}>{value}</span> of {max} {unit}
              </Txt>
              {overNote && (
                <Txt as="span" variant="caption" tone="muted">
                  {overNote}
                </Txt>
              )}
              {overage && (
                <Txt as="span" variant="body-sm" tone="muted" numeric className="ml-auto">
                  <span className="text-destructive-indicator">{overage}</span> overage
                </Txt>
              )}
            </span>
            <Meter value={value} max={max} aria-label={name} aria-hidden />
          </span>
          <DisclosureChevron direction="right" className="size-icon-sm self-center" />
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="px-2 pb-2">
          <Table variant="inset" aria-label={`${name} by project`}>
            <Table.Header placement="inside">
              <Table.Row>
                <Table.Head className="w-full">Project</Table.Head>
                <Table.Head align="end">Used</Table.Head>
                <Table.Head align="end">Share</Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {projects.map(project => (
                <Table.Row key={project.name}>
                  <Table.Cell>
                    <span className="flex items-baseline gap-2">
                      {project.name}
                      {project.kind && (
                        <Txt as="span" variant="caption" tone="muted">
                          {project.kind}
                        </Txt>
                      )}
                    </span>
                  </Table.Cell>
                  <Table.Cell align="end">{project.used}</Table.Cell>
                  <Table.Cell align="end" tone="muted">
                    {project.share}
                  </Table.Cell>
                </Table.Row>
              ))}
              <Table.Row>
                <Table.Cell colSpan={3}>
                  <Button
                    variant="link"
                    size="sm"
                    iconEnd={<IconArrowUpRight />}
                    render={<a href="#usage-by-project" />}
                  >
                    View {noun} by project
                  </Button>
                </Table.Cell>
              </Table.Row>
            </Table.Body>
          </Table>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export const ExpandableRows: Story = {
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        story:
          'Rows that open in place, as on the Usage page: a `SettingsContainer` of `Collapsible`s, each trigger a full-width row with its reading and `Meter`, each panel an inset `Table` whose header and closing link sit inside the inset with the rows (`Table.Header placement="inside"`). Any number can be open at once, and the chevron is the only change on an open row.',
      },
    },
  },
  render: () => (
    <div className="max-w-4xl">
      <SettingsContainer>
        {ALLOWANCES.map(allowance => (
          <AllowanceRow key={allowance.name} allowance={allowance} />
        ))}
      </SettingsContainer>
    </div>
  ),
};

export const NestedSection: Story = {
  parameters: {
    docs: {
      description: {
        story:
          'A quiet section toggle in a form: a muted caption trigger (`variant="caption" tone="muted"`) that resolves to ink when pointed at, its chevron following. The fields it opens sit 8px under it (`gap="field"`), indented behind a guide line (`nested`).',
      },
    },
  },
  render: () => (
    <Collapsible defaultOpen className="w-80">
      <CollapsibleTrigger variant="caption" tone="muted">
        <DisclosureChevron direction="right" className="size-3.5" />
        Shipping address
      </CollapsibleTrigger>
      <CollapsibleContent gap="field" nested>
        <div className="flex flex-col gap-2">
          <Txt variant="body-sm">221B Baker Street</Txt>
          <Txt variant="body-sm">London NW1 6XE</Txt>
        </div>
      </CollapsibleContent>
    </Collapsible>
  ),
};
