import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { AgentIndicator } from '../components/AgentIndicator';
import { Avatar } from '../components/Avatar';
import { Badge } from '../components/Badge';
import { BillingIllustration } from '../components/BillingIllustration';
import { BrandLoader } from '../components/BrandLoader';
import { Breadcrumb, Crumb } from '../components/Breadcrumb';
import { Button } from '../components/Button';
import { ButtonsGroup } from '../components/ButtonsGroup';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '../components/Card';
import { Checkbox } from '../components/Checkbox';
import { ClampedText } from '../components/ClampedText';
import { Code } from '../components/Code';
import { CodeBlock } from '../components/CodeBlock';
import { CodeDiff } from '../components/CodeDiff';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/Collapsible';
import { CollapsibleBox, useCollapsibleBox } from '../components/CollapsibleBox';
import { Combobox } from '../components/Combobox';
import {
  Comment,
  CommentComposer,
  CommentComposerInput,
  CommentComposerSend,
  CommentItem,
  CommentItemAuthor,
  CommentItemBody,
  CommentItemHeader,
  CommentItemTimestamp,
  CommentList,
} from '../components/Comment';
import { CompactNumber } from '../components/CompactNumber';
import { ContextMenu } from '../components/ContextMenu';
import { CopyButton } from '../components/CopyButton';
import { CopyField } from '../components/CopyField';
import { DataKeysAndValues } from '../components/DataKeysAndValues';
import {
  Dialog,
  DialogAction,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../components/Dialog';
import { DiffStat } from '../components/DiffStat';
import { DisclosureChevron } from '../components/DisclosureChevron';
import { DropdownMenu } from '../components/DropdownMenu';
import { EmptyState } from '../components/EmptyState';
import { Field, FieldContent, FieldDescription, FieldItem, FieldLabel } from '../components/Field';
import { Form } from '../components/Form';
import { GrainFill } from '../components/GrainFill';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../components/HoverCard';
import { InlineCode } from '../components/InlineCode';
import { Input } from '../components/Input';
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '../components/InputGroup';
import {
  InputNumber,
  InputNumberDecrement,
  InputNumberGroup,
  InputNumberIncrement,
  InputNumberInput,
} from '../components/InputNumber';
import { Kbd } from '../components/Kbd';
import { KeyValueList } from '../components/KeyValueList';
import { Label } from '../components/Label';
import { Logo } from '../components/Logo';
import { Message } from '../components/Message';
import { Meter } from '../components/Meter';
import { MetricsKpiCard } from '../components/MetricsKpiCard';
import { MetricsLineChart } from '../components/MetricsLineChart';
import { Notice } from '../components/Notice';
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationLink,
  PaginationNext,
  PaginationPrevious,
} from '../components/Pagination';
import { PendingIndicator } from '../components/PendingIndicator';
import { Popover, PopoverContent, PopoverTrigger } from '../components/Popover';
import { ProductAvatar } from '../components/ProductAvatar';
import { ProductBadge } from '../components/ProductBadge';
import { RadioGroup, RadioGroupItem } from '../components/RadioGroup';
import { RelativeTimestamp } from '../components/RelativeTimestamp';
import { RotatingText } from '../components/RotatingText';
import {
  RuleCard,
  RuleCardBody,
  RuleCardDragHandle,
  RuleCardHeader,
  RuleCardOutcome,
  RuleCardStep,
  RuleCardTitle,
} from '../components/RuleCard';
import {
  RuleAddButton,
  RuleLine,
  RuleLineContent,
  RuleLineHint,
  RuleLineKeyword,
  RuleLineLogic,
  RuleLineRemove,
  RuleLines,
} from '../components/RuleLines';
import type { RuleLogic } from '../components/RuleLines';
import { ScrollArea } from '../components/ScrollArea';
import { SearchInput } from '../components/SearchInput';
import { SegmentedControl, SegmentedControlItem } from '../components/SegmentedControl';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/Select';
import { Skeleton } from '../components/Skeleton';
import { Slider } from '../components/Slider';
import { Sparkline } from '../components/Sparkline';
import { Spinner } from '../components/Spinner';
import { Status, deployStates } from '../components/StatusIndicators';
import type { StatusPresentation } from '../components/StatusIndicators';
import { Steps } from '../components/Steps';
import { Switch } from '../components/Switch';
import { Cell, Row, Table, Tbody, Th, Thead, TxtCell } from '../components/Table';
import { Tab, TabContent, TabList, Tabs } from '../components/Tabs';
import { TextAndIcon } from '../components/Text';
import { Textarea } from '../components/Textarea';
import { ThemeToggle } from '../components/ThemeToggle';
import { ThinkingLevelPicker } from '../components/ThinkingLevel';
import { ALL_LEVELS } from '../components/ThinkingLevel/thinking-level-story-data';
import type { Level } from '../components/ThinkingLevel/thinking-level-story-data';
import { Toaster, toast } from '../components/Toaster';
import { TokenBudget } from '../components/TokenBudget';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../components/Tooltip';
import { Truncate } from '../components/Truncate';
import { Txt } from '../components/Txt';
import { IconArrowRight } from '../icons/central/IconArrowRight';
import { IconClock } from '../icons/central/IconClock';
import { IconCodeBrackets } from '../icons/central/IconCodeBrackets';
import { IconKey2 } from '../icons/central/IconKey2';
import { IconPlusMedium } from '../icons/central/IconPlusMedium';
import { IconRobot } from '../icons/central/IconRobot';
import { IconServer } from '../icons/central/IconServer';
import { IconShieldCheck } from '../icons/central/IconShieldCheck';

/**
 * One wide page of realistic cards built only from design system parts, to see how
 * tokens, type and components hold together before opening any single story.
 */
const meta: Meta = {
  title: 'Design System/Overview',
  parameters: { layout: 'fullscreen' },
};

export default meta;
type Story = StoryObj;

const runsByMonth = [
  { month: 'Jul', runs: 42 },
  { month: 'Aug', runs: 61 },
  { month: 'Sep', runs: 55 },
  { month: 'Oct', runs: 78 },
  { month: 'Nov', runs: 70 },
  { month: 'Dec', runs: 94 },
];

function AgentRunsCard() {
  const peak = Math.max(...runsByMonth.map(m => m.runs));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent runs</CardTitle>
        <CardDescription>Last 6 months, all environments</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <div className="flex h-36 items-end gap-3">
          {runsByMonth.map(({ month, runs }) => (
            <div key={month} className="flex h-full flex-1 flex-col items-center justify-end gap-2">
              <div className="w-full rounded-sm bg-(--chart-blue)" style={{ height: `${(runs / peak) * 100}%` }} />
              <Txt variant="meta" tone="muted">
                {month}
              </Txt>
            </div>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Stat label="Next deploy" value="Dec 5" caption="Scheduled, production" />
          <Stat label="Success rate" value="98.2%" caption="Up 1.4% this month" />
        </div>
      </CardContent>
      <CardFooter>
        <Button className="w-full">View full report</Button>
      </CardFooter>
    </Card>
  );
}

function Stat({ label, value, caption }: { label: string; value: string; caption: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-lg bg-muted p-3">
      <Txt variant="eyebrow" tone="muted" className="uppercase">
        {label}
      </Txt>
      <Txt variant="subheading" className="tabular-nums">
        {value}
      </Txt>
      <Txt variant="caption" tone="muted">
        {caption}
      </Txt>
    </div>
  );
}

function RateLimitCard() {
  const [limit, setLimit] = useState(2500);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Rate limit</CardTitle>
        <CardDescription>Requests per minute before the gateway starts returning 429.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <Field>
          <FieldLabel>Model provider</FieldLabel>
          <Select defaultValue="openai">
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="openai">OpenAI</SelectItem>
              <SelectItem value="anthropic">Anthropic</SelectItem>
              <SelectItem value="google">Google</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between">
            <Txt variant="label">Requests per minute</Txt>
            <Txt variant="heading" className="tabular-nums">
              {limit.toLocaleString('en-US')}
            </Txt>
          </div>
          <Slider value={[limit]} onValueChange={([v]) => setLimit(v ?? limit)} min={100} max={10000} step={100} />
          <div className="flex justify-between">
            <Txt variant="caption" tone="muted">
              100 (min)
            </Txt>
            <Txt variant="caption" tone="muted">
              10,000 (max)
            </Txt>
          </div>
        </div>
        <Field>
          <FieldLabel>Notes</FieldLabel>
          <Textarea placeholder="Why this limit was set" rows={3} />
        </Field>
      </CardContent>
      <CardFooter>
        <Button variant="primary" className="w-full">
          Save limit
        </Button>
      </CardFooter>
    </Card>
  );
}

function UsageCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Usage this month</CardTitle>
        <CardDescription>Resets on Jan 1</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <UsageRow
          label="Tokens"
          value="12.4M"
          trend={[4, 5, 4.5, 6, 7, 6.5, 8, 9, 8.5, 10]}
          color="var(--chart-green)"
        />
        <UsageRow
          label="Tool calls"
          value="48,210"
          trend={[6, 5, 7, 6, 5, 6, 4, 5, 6, 7]}
          color="var(--chart-purple)"
        />
        <Meter value={148} max={360} label="Compute" aria-label="Compute" aria-valuetext="148 of 360 GB-hours" />
        <Meter value={9.1} max={10} label="Storage" aria-label="Storage" aria-valuetext="9.1 of 10 GB" />
      </CardContent>
    </Card>
  );
}

function UsageRow({ label, value, trend, color }: { label: string; value: string; trend: number[]; color: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="flex flex-col">
        <Txt variant="caption" tone="muted">
          {label}
        </Txt>
        <Txt variant="display" className="tabular-nums">
          {value}
        </Txt>
      </div>
      <Sparkline values={trend} color={color} className="h-8 w-28" />
    </div>
  );
}

function ApiKeyCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>API access</CardTitle>
        <CardDescription>Rotate the key used by your deployed server.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Field>
          <FieldLabel>Key name</FieldLabel>
          <Input defaultValue="production-server" />
        </Field>
        <Field>
          <FieldLabel>Current key</FieldLabel>
          <Input type="password" defaultValue="sk_live_000000000000" readOnly />
        </Field>
        <Button className="w-full" icon={<IconKey2 />}>
          Rotate key
        </Button>
        <Notice variant="destructive" title="Danger zone">
          <Notice.Message>Revoking stops every client using this key.</Notice.Message>
        </Notice>
      </CardContent>
    </Card>
  );
}

const runStates = {
  done: { label: 'Done', tone: 'success', description: 'The run finished.' },
  running: { label: 'Running', tone: 'progress', description: 'The run is in progress.' },
  failed: { label: 'Failed', tone: 'error', description: 'The run failed.' },
  paused: { label: 'Paused', tone: 'neutral', glyph: 'ring', description: 'The run is waiting on approval.' },
} satisfies Record<string, StatusPresentation>;

const recentRuns: { name: string; detail: string; when: string; status: ReactNode }[] = [
  {
    name: 'support-agent',
    detail: 'Answered ticket #4821',
    when: 'Just now',
    status: <Status presentation={runStates.done} className="text-caption" />,
  },
  {
    name: 'research-agent',
    detail: 'Summarized 12 sources',
    when: '2 min ago',
    status: <Status presentation={runStates.running} className="text-caption" />,
  },
  {
    name: 'billing-workflow',
    detail: 'Invoice sync',
    when: '14 min ago',
    status: <Status presentation={runStates.failed} className="text-caption" />,
  },
  {
    name: 'triage-agent',
    detail: 'Labeled 6 issues',
    when: '1 h ago',
    status: <Status presentation={runStates.done} className="text-caption" />,
  },
  {
    name: 'nightly-evals',
    detail: 'Waiting on approval',
    when: '3 h ago',
    status: <Status presentation={runStates.paused} className="text-caption" />,
  },
];

function RecentRunsCard() {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>Recent runs</CardTitle>
          <Button variant="ghost" size="sm" iconEnd={<IconArrowRight />}>
            View all
          </Button>
        </div>
        <CardDescription>Agents and workflows across your project.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col divide-y divide-border">
        {recentRuns.map(run => (
          <div key={run.name} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-icon">
              <IconRobot />
            </span>
            <div className="flex min-w-0 flex-1 flex-col">
              <Txt variant="label" font="mono" className="truncate">
                {run.name}
              </Txt>
              <Txt variant="caption" tone="muted" className="truncate">
                {run.detail}
              </Txt>
            </div>
            <Txt variant="caption" tone="muted" className="hidden sm:block">
              {run.when}
            </Txt>
            {run.status}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function PreferencesCard() {
  const [density, setDensity] = useState('comfortable');
  return (
    <Card>
      <CardHeader>
        <CardTitle>Preferences</CardTitle>
        <CardDescription>How Studio behaves for you.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <Field orientation="horizontal" className="justify-between gap-4">
          <FieldContent>
            <FieldLabel>Trace sampling</FieldLabel>
            <FieldDescription>Record a trace for every run.</FieldDescription>
          </FieldContent>
          <Switch defaultChecked aria-label="Trace sampling" />
        </Field>
        <Field orientation="horizontal" className="justify-between gap-4">
          <FieldContent>
            <FieldLabel>Email alerts</FieldLabel>
            <FieldDescription>When a workflow fails twice in a row.</FieldDescription>
          </FieldContent>
          <Switch aria-label="Email alerts" />
        </Field>
        <div className="flex flex-col gap-2">
          <Txt variant="label">Density</Txt>
          <SegmentedControl aria-label="Density" value={density} onValueChange={setDensity}>
            <SegmentedControlItem value="compact">Compact</SegmentedControlItem>
            <SegmentedControlItem value="comfortable">Comfortable</SegmentedControlItem>
            <SegmentedControlItem value="spacious">Spacious</SegmentedControlItem>
          </SegmentedControl>
        </div>
        <Field orientation="horizontal">
          <Checkbox defaultChecked />
          <FieldLabel>Open traces in a side panel</FieldLabel>
        </Field>
      </CardContent>
      <CardFooter className="justify-between">
        <Button variant="ghost">Reset</Button>
        <Button variant="primary">Save preferences</Button>
      </CardFooter>
    </Card>
  );
}

function EmptyCard() {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
        <Button size="icon-md" aria-label="Create agent">
          <IconPlusMedium />
        </Button>
        <Txt variant="card-title">No agents yet</Txt>
        <Txt variant="body-sm" tone="muted" className="max-w-64">
          Create your first agent to start running tools, memory and evals.
        </Txt>
        <Button variant="primary" size="sm">
          Create agent
        </Button>
      </CardContent>
    </Card>
  );
}

function DeploymentTabsCard() {
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <Tabs defaultTab="overview">
          <TabList variant="pill">
            <Tab value="overview">Overview</Tab>
            <Tab value="env">Environment</Tab>
            <Tab value="logs">Logs</Tab>
          </TabList>
          <TabContent value="overview">
            <div className="flex flex-col gap-3 pt-4">
              <KeyRow icon={<IconServer />} label="Server" value="mastra-prod-eu" />
              <KeyRow icon={<IconCodeBrackets />} label="Commit" value="3e18ee6" mono />
              <KeyRow icon={<IconClock />} label="Deployed" value="Today, 16:50" />
              <KeyRow
                icon={<IconShieldCheck />}
                label="Health"
                value={
                  <Status
                    presentation={{ ...deployStates.ready, description: 'Serving traffic.' }}
                    className="text-caption"
                  />
                }
              />
            </div>
          </TabContent>
          <TabContent value="env">
            <Txt variant="body-sm" tone="muted" className="pt-4">
              12 variables, 3 secrets.
            </Txt>
          </TabContent>
          <TabContent value="logs">
            <Txt variant="body-sm" tone="muted" className="pt-4">
              No errors in the last 24 hours.
            </Txt>
          </TabContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}

function KeyRow({ icon, label, value, mono }: { icon: ReactNode; label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-icon">{icon}</span>
      <Txt variant="body-sm" tone="muted" className="flex-1">
        {label}
      </Txt>
      {typeof value === 'string' ? (
        <Txt variant="label" font={mono ? 'mono' : undefined}>
          {value}
        </Txt>
      ) : (
        value
      )}
    </div>
  );
}

const members = [
  { name: 'Ada Park', email: 'ada@acme.dev', initials: 'AP', role: 'owner' },
  { name: 'Sam Ortiz', email: 'sam@acme.dev', initials: 'SO', role: 'admin' },
  { name: 'Lee Chen', email: 'lee@acme.dev', initials: 'LC', role: 'member' },
];

function TeamCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Team</CardTitle>
        <CardDescription>Invite people to this project.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex gap-2">
          <Input placeholder="name@company.com" className="flex-1" />
          <Button variant="primary">Invite</Button>
        </div>
        {members.map(member => (
          <div key={member.email} className="flex items-center gap-3">
            <Avatar size="control">
              <Avatar.Fallback>{member.initials}</Avatar.Fallback>
            </Avatar>
            <div className="flex min-w-0 flex-1 flex-col">
              <Txt variant="label">{member.name}</Txt>
              <Txt variant="caption" tone="muted" className="truncate">
                {member.email}
              </Txt>
            </div>
            <Select defaultValue={member.role}>
              <SelectTrigger size="sm" variant="ghost" className="w-28 shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="owner">Owner</SelectItem>
                <SelectItem value="admin">Admin</SelectItem>
                <SelectItem value="member">Member</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function TypeCard() {
  return (
    <Card>
      <CardHeader>
        <Txt variant="eyebrow" tone="muted" className="uppercase">
          Typography
        </Txt>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <Txt variant="display-lg">Agents</Txt>
        <Txt variant="title">Build, deploy, observe</Txt>
        <Txt variant="body">
          Body text carries descriptions and reads comfortably at length across a card or a page.
        </Txt>
        <Txt variant="caption" tone="muted">
          Captions explain a value without competing with it.
        </Txt>
        <Txt variant="meta" font="mono" tone="muted">
          trace_id 7f3a…c19e
        </Txt>
      </CardContent>
    </Card>
  );
}

function StatusCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Status</CardTitle>
        <CardDescription>Status dots for deploy and run states.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-x-5 gap-y-3 text-caption text-foreground">
        {Object.values(deployStates).map(state => (
          <Status key={state.label} presentation={{ ...state, description: state.label }} />
        ))}
      </CardContent>
    </Card>
  );
}

function WorkspaceHeaderCard() {
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3">
          <Logo />
          <ThemeToggle size="sm" />
        </div>
        <Breadcrumb label="Location">
          <Crumb as="a" to="#">
            Acme
          </Crumb>
          <Crumb as="a" to="#">
            Projects
          </Crumb>
          <Crumb as="span" to="#" isCurrent>
            support-bot
          </Crumb>
        </Breadcrumb>
        <div className="flex flex-wrap items-center gap-2">
          <ProductAvatar product="studio" size="sm" />
          <ProductBadge product="studio" />
          <ProductBadge product="server" />
          <ProductBadge product="observability" />
        </div>
        <TextAndIcon>
          <IconClock />
          <RelativeTimestamp value={new Date(Date.now() - 1000 * 60 * 42)} label="Updated" />
        </TextAndIcon>
      </CardContent>
    </Card>
  );
}

function CommandSearchCard() {
  const [query, setQuery] = useState('');
  return (
    <Card>
      <CardHeader>
        <CardTitle>Find anything</CardTitle>
        <CardDescription>
          Press <Kbd size="sm">⌘</Kbd> <Kbd size="sm">K</Kbd> from any page.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <SearchInput label="Search agents" placeholder="Search agents" value={query} onValueChange={setQuery} />
        <InputGroup>
          <InputGroupAddon>
            <InputGroupText>https://</InputGroupText>
          </InputGroupAddon>
          <InputGroupInput placeholder="api.acme.dev" />
        </InputGroup>
        <Field>
          <FieldLabel>Framework</FieldLabel>
          <Combobox options={frameworkOptions} placeholder="Select a framework" />
        </Field>
      </CardContent>
    </Card>
  );
}

const frameworkOptions = [
  { label: 'Next.js', value: 'next' },
  { label: 'Hono', value: 'hono' },
  { label: 'Express', value: 'express' },
];

function ModelCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Model</CardTitle>
        <CardDescription>Pick the reasoning budget for this agent.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <RadioGroup defaultValue="balanced">
          <FieldItem>
            <RadioGroupItem value="fast" />
            <FieldLabel>Fast, lowest cost</FieldLabel>
          </FieldItem>
          <FieldItem>
            <RadioGroupItem value="balanced" />
            <FieldLabel>Balanced</FieldLabel>
          </FieldItem>
          <FieldItem>
            <RadioGroupItem value="deep" />
            <FieldLabel>Deep reasoning</FieldLabel>
          </FieldItem>
        </RadioGroup>
        <TokenBudget label="Message window" tokens={14_900} threshold={30_000} tone="messages" working={false} />
        <ButtonsGroup>
          <Button>Duplicate</Button>
          <Button>Export</Button>
          <DropdownMenu>
            <DropdownMenu.Trigger aria-label="More actions">More</DropdownMenu.Trigger>
            <DropdownMenu.Content>
              <DropdownMenu.Item>Rename</DropdownMenu.Item>
              <DropdownMenu.Item>Move to folder</DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item>Delete</DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
        </ButtonsGroup>
      </CardContent>
    </Card>
  );
}

function AgentThinkingCard() {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-3 py-6 text-center">
        <AgentIndicator state="thinking" className="size-20" />
        <Txt variant="card-title">support-agent is working</Txt>
        <Txt variant="body-sm" tone="muted">
          <RotatingText messages={['Reading the ticket…', 'Searching docs…', 'Drafting a reply…']} intervalMs={1500} />
        </Txt>
        <div className="flex items-center gap-3">
          <Spinner />
          <Spinner variant="pulse" />
          <PendingIndicator />
        </div>
      </CardContent>
    </Card>
  );
}

const installCommand = 'pnpm add @mastra/core';

function InstallCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Get started</CardTitle>
      </CardHeader>
      <CardContent>
        <Steps>
          <Steps.Step title="Install the SDK" description="Run this from the root of your project.">
            <CodeBlock code={installCommand} lang="bash" />
          </Steps.Step>
          <Steps.Step title="Create an agent">
            <Txt variant="body-sm" tone="muted">
              Export it from <InlineCode>src/mastra/index.ts</InlineCode>.
            </Txt>
          </Steps.Step>
          <Steps.Step title="Copy your key">
            <div className="flex items-center gap-2">
              <Txt variant="label" font="mono">
                <Truncate charCount={18}>sk_live_7f3a9c19e2b04d</Truncate>
              </Txt>
              <CopyButton content="sk_live_7f3a9c19e2b04d" tooltip="Copy key" />
            </div>
          </Steps.Step>
        </Steps>
      </CardContent>
    </Card>
  );
}

const traces = [
  { id: 'run_8d1', agent: 'support-agent', tokens: 18_420, status: runStates.done },
  { id: 'run_8d0', agent: 'research-agent', tokens: 241_300, status: runStates.running },
  { id: 'run_8cf', agent: 'billing-workflow', tokens: 3_150, status: runStates.failed },
];

function TracesCard() {
  const [page, setPage] = useState(0);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Traces</CardTitle>
        <CardDescription>Latest runs with token usage.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <Table>
          <Thead>
            <Th>Run</Th>
            <Th>Tokens</Th>
            <Th>Status</Th>
          </Thead>
          <Tbody>
            {traces.map(trace => (
              <Row key={trace.id}>
                <TxtCell>{trace.agent}</TxtCell>
                <Cell>
                  <CompactNumber value={trace.tokens} />
                </Cell>
                <Cell>
                  <Status presentation={trace.status} className="text-caption" />
                </Cell>
              </Row>
            ))}
          </Tbody>
        </Table>
        <Pagination>
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious disabled={page <= 0} onClick={() => setPage(page - 1)} />
            </PaginationItem>
            {[0, 1, 2].map(p => (
              <PaginationItem key={p}>
                <PaginationLink aria-label={`Page ${p + 1}`} isActive={p === page} onClick={() => setPage(p)}>
                  {p + 1}
                </PaginationLink>
              </PaginationItem>
            ))}
            <PaginationItem>
              <PaginationNext disabled={page >= 2} onClick={() => setPage(page + 1)} />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
      </CardContent>
    </Card>
  );
}

function SpanDetailsCard() {
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <CardTitle>Span details</CardTitle>
          <DiffStat additions={12} deletions={3} />
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <DataKeysAndValues>
          <DataKeysAndValues.Key>Status</DataKeysAndValues.Key>
          <DataKeysAndValues.Value>Running</DataKeysAndValues.Value>
          <DataKeysAndValues.Key>Duration</DataKeysAndValues.Key>
          <DataKeysAndValues.Value>1.23s</DataKeysAndValues.Value>
          <DataKeysAndValues.Key>Model</DataKeysAndValues.Key>
          <DataKeysAndValues.Value>gpt-4o</DataKeysAndValues.Value>
        </DataKeysAndValues>
        <ClampedText variant="caption" className="text-muted-foreground">
          The agent read the ticket, searched three knowledge base articles, called the refund tool once with the order
          id, then drafted a reply for a human to approve. The refund tool returned a pending status, so the reply asks
          the customer to wait for a confirmation email before trying again.
        </ClampedText>
        <Collapsible>
          <CollapsibleTrigger className="text-ui-sm flex w-full items-center justify-between text-foreground">
            Raw input
            <DisclosureChevron className="size-4" />
          </CollapsibleTrigger>
          <CollapsibleContent className="pt-3">
            <CodeBlock code='{ "ticket": 4821 }' lang="json" />
          </CollapsibleContent>
        </Collapsible>
      </CardContent>
    </Card>
  );
}

function OverlaysCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Overlays</CardTitle>
        <CardDescription>Tooltip, hover card and popover.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-3">
        <Tooltip>
          <TooltipTrigger
            render={
              <Button size="icon-md" aria-label="Deploy">
                <IconServer />
              </Button>
            }
          />
          <TooltipContent>Deploy to production</TooltipContent>
        </Tooltip>
        <HoverCard>
          <HoverCardTrigger className="cursor-help text-body text-foreground underline">support-agent</HoverCardTrigger>
          <HoverCardContent>Answers customer tickets using the docs and the refund tool.</HoverCardContent>
        </HoverCard>
        <Popover>
          <PopoverTrigger>Filters</PopoverTrigger>
          <PopoverContent>
            <Field>
              <FieldLabel>Agent</FieldLabel>
              <Input defaultValue="support-agent" />
            </Field>
          </PopoverContent>
        </Popover>
        <Avatar.Group>
          {members.map(member => (
            <Avatar key={member.email} size="sm">
              <Avatar.Fallback>{member.initials}</Avatar.Fallback>
            </Avatar>
          ))}
        </Avatar.Group>
      </CardContent>
    </Card>
  );
}

function LoadingCard() {
  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <Skeleton className="size-10 rounded-full" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-3 w-3/4" />
          </div>
        </div>
        <Skeleton className="h-24 w-full rounded-lg" />
      </CardContent>
    </Card>
  );
}

function NoDatasetsCard() {
  return (
    <Card>
      <CardContent>
        <EmptyState
          titleSlot="No datasets"
          descriptionSlot="Upload a CSV to start running evals."
          actionSlot={<Button variant="primary">Upload dataset</Button>}
        />
      </CardContent>
    </Card>
  );
}

const agentSourceBefore = `export const agent = new Agent({\n  name: 'support',\n  model: 'openai/gpt-4o',\n});`;
const agentSourceAfter = `export const agent = new Agent({\n  name: 'support',\n  model: 'openai/gpt-5',\n  tools: { refund },\n});`;

function CodeReviewCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Code</CardTitle>
        <CardDescription>Highlighted source and a side-by-side diff.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Code code={agentSourceAfter} lang="typescript" />
        <CodeDiff codeA={agentSourceBefore} codeB={agentSourceAfter} filename="src/agents/support.ts" />
      </CardContent>
    </Card>
  );
}

function ConversationCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Conversation</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Message from="user">Can I get a refund for order 1042?</Message>
        <Message from="assistant">
          Yes. The order is within 30 days, so I issued a full refund to the original card.
        </Message>
        <Comment variant="embed">
          <CommentList>
            <CommentItem>
              <CommentItemHeader>
                <CommentItemAuthor>Ada Lovelace</CommentItemAuthor>
                <CommentItemTimestamp dateTime="2026-12-03T09:00:00Z">2h ago</CommentItemTimestamp>
              </CommentItemHeader>
              <CommentItemBody>Good answer. Let&apos;s add the refund policy link.</CommentItemBody>
            </CommentItem>
          </CommentList>
          <CommentComposer aria-label="Add a comment">
            <CommentComposerInput aria-label="Comment" placeholder="Reply">
              <CommentComposerSend />
            </CommentComposerInput>
          </CommentComposer>
        </Comment>
      </CardContent>
    </Card>
  );
}

function RoutingRulesCard() {
  const [logic, setLogic] = useState<RuleLogic>('AND');
  const [enabled, setEnabled] = useState(true);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Routing rules</CardTitle>
        <CardDescription>Send matching tickets to an agent.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <RuleCard inactive={!enabled}>
          <RuleCardHeader>
            <RuleCardDragHandle aria-label="Reorder billing" />
            <RuleCardStep>If</RuleCardStep>
            <RuleCardTitle>Billing</RuleCardTitle>
            <Switch aria-label="Use billing" checked={enabled} onCheckedChange={setEnabled} />
          </RuleCardHeader>
          <RuleCardBody>
            <RuleLines role="group" aria-label="billing conditions">
              <RuleLine>
                <RuleLineKeyword>Where</RuleLineKeyword>
                <RuleLineContent>
                  <Badge>Label is billing</Badge>
                  <RuleLineRemove aria-label="Remove condition" />
                </RuleLineContent>
              </RuleLine>
              <RuleLine>
                <RuleLineLogic value={logic} onValueChange={setLogic} />
                <RuleLineContent>
                  <Badge>Priority is high</Badge>
                  <RuleLineHint>Matches 12 open tickets.</RuleLineHint>
                </RuleLineContent>
              </RuleLine>
            </RuleLines>
          </RuleCardBody>
          <RuleCardOutcome label="Send to">
            <Badge variant="info">billing-agent</Badge>
          </RuleCardOutcome>
        </RuleCard>
        <RuleAddButton icon={<IconPlusMedium />}>Add route</RuleAddButton>
      </CardContent>
    </Card>
  );
}

const agentFacts = [
  { key: 'tools', label: 'Tools', value: '3 tools', icon: <IconCodeBrackets /> },
  { key: 'model', label: 'Model', value: 'openai/gpt-5', icon: <IconRobot /> },
  { key: 'memory', label: 'Memory', value: 'Enabled', icon: <IconServer /> },
];

function AgentSettingsFormCard() {
  const [thinking, setThinking] = useState<Level>('medium');
  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent settings</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <KeyValueList data={agentFacts} />
        <Form onSubmit={event => event.preventDefault()}>
          <Field>
            <Label htmlFor="max-steps">Max steps</Label>
            <InputNumber defaultValue={5}>
              <InputNumberGroup>
                <InputNumberDecrement />
                <InputNumberInput id="max-steps" />
                <InputNumberIncrement />
              </InputNumberGroup>
            </InputNumber>
          </Field>
          <ThinkingLevelPicker options={ALL_LEVELS} value={thinking} label="Thinking" onChange={setThinking} />
          <CopyField value="agent_01KJGEY548CS1D3VYS5YY27PGS" label="agent ID" />
        </Form>
      </CardContent>
    </Card>
  );
}

function ConfirmDeleteDialog() {
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="destructive">Delete agent</Button>} />
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Delete support-agent?</DialogTitle>
          <DialogDescription>Its threads and traces are deleted too. This can&apos;t be undone.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogCancel>Cancel</DialogCancel>
          <DialogAction onConfirm={() => toast.success('Agent deleted')}>Delete</DialogAction>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ChangelogCard() {
  const box = useCollapsibleBox({ collapsedHeight: 96 });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Changelog</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <CollapsibleBox state={box} expandLabel="Show more">
          {['Streaming tool calls', 'Agent networks', 'Faster cold starts', 'Workspace sandboxes'].map(item => (
            <Txt key={item} as="p" variant="body" className="mb-2">
              {item} shipped this week.
            </Txt>
          ))}
        </CollapsibleBox>
        <ScrollArea className="h-24 rounded-md border border-border p-3">
          {Array.from({ length: 10 }, (_, index) => (
            <Txt key={index} as="p" variant="body-sm" tone="muted">
              Build {120 - index} passed
            </Txt>
          ))}
        </ScrollArea>
        <ContextMenu>
          <ContextMenu.Trigger className="rounded-md border border-dashed border-border p-4 text-center">
            <Txt variant="caption" tone="muted">
              Right click for actions
            </Txt>
          </ContextMenu.Trigger>
          <ContextMenu.Content>
            <ContextMenu.Item>Rename</ContextMenu.Item>
            <ContextMenu.Item>Duplicate</ContextMenu.Item>
            <ContextMenu.Separator />
            <ContextMenu.Item>Delete</ContextMenu.Item>
          </ContextMenu.Content>
        </ContextMenu>
        <div className="flex gap-2">
          <ConfirmDeleteDialog />
          <Button onClick={() => toast.success('Agent saved')}>Show toast</Button>
        </div>
      </CardContent>
    </Card>
  );
}

const requestData = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((day, index) => ({
  day,
  success: [820, 932, 901, 1290, 1330, 1120, 980][index],
  errors: [32, 18, 41, 22, 15, 9, 27][index],
}));

function RequestsCard() {
  return (
    <Card>
      <CardContent className="flex flex-col gap-4">
        <MetricsKpiCard>
          <MetricsKpiCard.Label icon={<IconRobot />}>Agent runs</MetricsKpiCard.Label>
          <MetricsKpiCard.ValueRow>
            <MetricsKpiCard.Value>
              <CompactNumber value={12310} />
            </MetricsKpiCard.Value>
            <MetricsKpiCard.Change comparison="vs previous 24h" changePct={15.3} prevValue="10,676" />
          </MetricsKpiCard.ValueRow>
          <MetricsKpiCard.Footer detail="41 runs today" prevValue="10,676" />
        </MetricsKpiCard>
        <MetricsLineChart
          data={requestData}
          xKey="day"
          height={160}
          series={[
            { dataKey: 'success', label: 'Success', color: 'var(--chart-green)' },
            { dataKey: 'errors', label: 'Errors', color: 'var(--chart-pink)', dashed: true },
          ]}
        />
      </CardContent>
    </Card>
  );
}

function PlanCard() {
  return (
    <Card>
      <div className="relative h-28 overflow-hidden rounded-t-lg">
        <GrainFill tone="info" width={480} height={112} className="absolute inset-0" />
      </div>
      <CardContent className="flex items-center gap-4">
        <BillingIllustration name="teams" tone="ink" />
        <div className="flex flex-1 flex-col">
          <Txt variant="card-title">Teams plan</Txt>
          <Txt variant="caption" tone="muted">
            Renews Jan 3
          </Txt>
        </div>
        <BrandLoader size="sm" />
      </CardContent>
    </Card>
  );
}

export const Overview: Story = {
  render: () => (
    <TooltipProvider>
      <div className="min-h-screen bg-background p-6 sm:p-10">
        <div className="mx-auto flex max-w-400 flex-col gap-8">
          <header className="flex flex-col gap-2">
            <Txt variant="eyebrow" tone="muted" className="uppercase">
              Design System
            </Txt>
            <Txt as="h1" variant="title">
              Overview
            </Txt>
            <Txt variant="body" tone="muted" className="max-w-180">
              Realistic cards composed only from design system tokens and components. Switch the theme in the toolbar to
              see both.
            </Txt>
          </header>
          <div className="columns-1 gap-6 2xl:columns-4 md:columns-2 xl:columns-3 [&>*]:mb-6 [&>*]:break-inside-avoid">
            <AgentRunsCard />
            <EmptyCard />
            <RateLimitCard />
            <TypeCard />
            <RecentRunsCard />
            <DeploymentTabsCard />
            <UsageCard />
            <StatusCard />
            <ApiKeyCard />
            <PreferencesCard />
            <TeamCard />
            <WorkspaceHeaderCard />
            <CommandSearchCard />
            <ModelCard />
            <AgentThinkingCard />
            <InstallCard />
            <TracesCard />
            <SpanDetailsCard />
            <OverlaysCard />
            <LoadingCard />
            <NoDatasetsCard />
            <CodeReviewCard />
            <ConversationCard />
            <RoutingRulesCard />
            <AgentSettingsFormCard />
            <ChangelogCard />
            <RequestsCard />
            <PlanCard />
          </div>
        </div>
      </div>
      <Toaster />
    </TooltipProvider>
  ),
};
