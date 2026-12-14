import type { ReactNode } from 'react';
import { presentTool } from './tool-presentation';
import {
  Activity,
  ActivityContent,
  ActivityDetail,
  ActivityDisclosure,
  ActivityHeader,
  ActivityIcon,
  ActivityLabel,
  ActivityLeading,
  ActivitySpacer,
  ActivitySummary,
  ActivityTrailing,
  ActivityTrigger,
} from '@/ds/components/ai/activity';
import type { ActivityStatus } from '@/ds/components/ai/activity';
import { Metadata } from '@/ds/components/Metadata';
import { ScrollArea } from '@/ds/components/ScrollArea';
import { Txt } from '@/ds/components/Txt';
import { IconArrowsHide } from '@/ds/icons/central/IconArrowsHide';
import { IconCrossMedium } from '@/ds/icons/central/IconCrossMedium';
import { pluralize } from '@/lib/string';

export interface ToolCallGroupStep {
  toolName: string;
  args: unknown;
  status: ActivityStatus;
  /** A successful tool result was recorded. Supply for every step to enable outcome counts; omit to keep legacy summaries. */
  hasResult?: boolean;
}

export interface ToolCallGroupProps {
  steps: ToolCallGroupStep[];
  /** Rendered ahead of the icon, e.g. the time the first step began. */
  leading?: ReactNode;
  children: ReactNode;
}

const MAX_KIND_GLYPHS = 4;

export function ToolCallGroup({ steps, leading, children }: ToolCallGroupProps) {
  const title = pluralize(steps.length, 'step');
  const running = steps.find(step => step.status === 'running');
  const live = running && presentTool(running.toolName, running.args);

  return (
    <Activity status={running ? 'running' : 'idle'} aria-label={`Tool group: ${title}`}>
      <ActivityTrigger>
        <ActivityHeader>
          <ActivityLeading>{leading}</ActivityLeading>
          <ActivityIcon>
            <IconArrowsHide aria-hidden className="size-icon-sm text-subtle-foreground" />
          </ActivityIcon>
          <ActivityLabel>{title}</ActivityLabel>
          {live && live.description ? (
            <ActivityLabel className="max-w-none min-w-0 shrink">{live.description}</ActivityLabel>
          ) : (
            live && live.detail && <ActivityDetail>{live.detail}</ActivityDetail>
          )}
          <GroupKinds steps={steps} />
          <ActivitySpacer rule />
          <ActivityTrailing>
            <GroupProgress steps={steps} />
          </ActivityTrailing>
          <ActivityDisclosure />
        </ActivityHeader>
      </ActivityTrigger>
      <ActivityContent className="py-0.5 pr-0 pl-2">
        <ScrollArea maxHeight="18rem" autoScroll={Boolean(running)} revealScrollbarOnHover={false}>
          {children}
        </ScrollArea>
      </ActivityContent>
    </Activity>
  );
}

function GroupProgress({ steps }: { steps: ToolCallGroupStep[] }) {
  const done = steps.filter(step => step.status !== 'running').length;
  if (done < steps.length) {
    return (
      <Txt as="span" variant="meta" tone="muted" className="shrink-0 tabular-nums">
        {done}/{steps.length}
      </Txt>
    );
  }
  const failed = steps.filter(step => step.status === 'error').length;
  const errorIndicator =
    failed > 0 ? (
      <IconCrossMedium role="img" aria-label="Failed" className="size-icon-sm shrink-0 text-destructive-foreground" />
    ) : null;
  // Older consumers only supply visual status, which cannot distinguish completed from interrupted calls.
  if (steps.some(step => step.hasResult === undefined)) return errorIndicator;

  const succeeded = steps.filter(step => step.status === 'idle' && step.hasResult).length;
  const incomplete = steps.length - succeeded - failed;
  const summary = [
    succeeded > 0 && `${succeeded} OK`,
    failed > 0 && `${failed} failed`,
    incomplete > 0 && `${incomplete} incomplete`,
  ].filter((part): part is string => typeof part === 'string');

  return (
    <>
      {errorIndicator}
      <Txt as="span" variant="meta" tone="muted" className="shrink-0 tabular-nums">
        <Metadata>
          {summary.map(part => (
            <Metadata.Item key={part}>{part}</Metadata.Item>
          ))}
        </Metadata>
      </Txt>
    </>
  );
}

function GroupKinds({ steps }: { steps: ToolCallGroupStep[] }) {
  const presented = steps.map(step => presentTool(step.toolName, step.args));
  const labels = new Set(presented.map(({ label }) => label));
  const glyphs = [...new Map(presented.map(({ pose, icon }) => [pose, icon]))].slice(0, MAX_KIND_GLYPHS);

  return (
    <ActivitySummary role="img" aria-label={[...labels].join(', ')} className="shrink-0 gap-1.5">
      {glyphs.map(([pose, Kind]) => (
        <Kind key={pose} size={12} className="text-subtle-foreground" />
      ))}
    </ActivitySummary>
  );
}
