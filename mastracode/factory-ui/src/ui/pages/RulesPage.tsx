import { Badge } from '@mastra/playground-ui/components/Badge';
import type { BadgeVariant } from '@mastra/playground-ui/components/Badge';
import { Button } from '@mastra/playground-ui/components/Button';
import { ButtonsGroup } from '@mastra/playground-ui/components/ButtonsGroup';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { ScrollArea } from '@mastra/playground-ui/components/ScrollArea';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@mastra/playground-ui/components/Select';
import { SkeletonText } from '@mastra/playground-ui/components/Skeleton';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { cn } from '@mastra/playground-ui/utils/cn';
import type { LucideIcon } from 'lucide-react';
import { useSearchParams } from 'react-router';

import { useFactoryDecisionAction, useFactoryDecisionHistory } from '@mastra/react/hooks/factory';
import { relativeTime } from '@mastra/playground-ui/domains/factory';
import { dayHeading, groupByDay } from '../domains/factory/activity';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { useSidebarHeaderSlots } from '../domains/chat/components/useSidebarHeaderSlots';
import { useActiveFactory } from '../domains/workspaces/components/FactoryLayout';
import { LoadMoreSentinel } from '../domains/factory/components/LoadMoreSentinel';
import { DayHeading, RailRow, RAIL_LIST, RAIL_MARK_TONE, RAIL_ROW_BODY } from '../domains/factory/components/Timeline';
import type { FactoryDecisionStatus, FactoryDecisionSummary } from '@internal/factory-contract';
import { RULE_DECISION_GROUPS, ruleDecisionGroup } from '../domains/factory/ruleDecisionGroups';
import type { RuleDecisionGroupKey } from '../domains/factory/ruleDecisionGroups';
import { IconCircleBanSign } from '@mastra/playground-ui/icons/central/IconCircleBanSign';
import { IconCircleCheck } from '@mastra/playground-ui/icons/central/IconCircleCheck';
import { IconCircleDashed } from '@mastra/playground-ui/icons/central/IconCircleDashed';
import { IconCircleX } from '@mastra/playground-ui/icons/central/IconCircleX';
import { IconFilter2 } from '@mastra/playground-ui/icons/central/IconFilter2';
import { IconArrowsRepeatRightLeft } from '@mastra/playground-ui/icons/central/IconArrowsRepeatRightLeft';
import { IconPause } from '@mastra/playground-ui/icons/central/IconPause';

const GROUP_PRESENTATION: Record<RuleDecisionGroupKey, { label: string; icon: LucideIcon }> = {
  all: { label: 'All effects', icon: IconFilter2 },
  active: { label: 'Active', icon: IconCircleDashed },
  proposed: { label: 'Awaiting approval', icon: IconPause },
  failed: { label: 'Failed', icon: IconCircleX },
  succeeded: { label: 'Succeeded', icon: IconCircleCheck },
};

const DECISION_GROUPS = RULE_DECISION_GROUPS.map(group => ({ ...group, ...GROUP_PRESENTATION[group.key] }));

const STATUS_STYLE: Record<
  FactoryDecisionStatus,
  { icon: LucideIcon; tone: BadgeVariant; label: string; live?: true }
> = {
  pending: { icon: IconCircleDashed, tone: 'info', label: 'queued' },
  proposed: { icon: IconPause, tone: 'warning', label: 'awaiting approval' },
  dismissed: { icon: IconCircleBanSign, tone: 'neutral', label: 'dismissed' },
  superseded: { icon: IconCircleBanSign, tone: 'neutral', label: 'superseded' },
  leased: { icon: IconCircleDashed, tone: 'cyan', label: 'running', live: true },
  retry: { icon: IconCircleDashed, tone: 'orange', label: 'retrying', live: true },
  succeeded: { icon: IconCircleCheck, tone: 'success', label: 'done' },
  failed: { icon: IconCircleX, tone: 'destructive', label: 'failed' },
};

/** Rule decisions and their durable queued effects for the active Factory. */
export function RulesPage() {
  const factory = useActiveFactory();
  const slots = useSidebarHeaderSlots();
  return (
    <PageLayout variant="page" {...slots}>
      <div className="flex h-full min-h-0 flex-col">
        <RulesContent factoryProjectId={factory.id} />
      </div>
    </PageLayout>
  );
}

function RulesContent({ factoryProjectId }: { factoryProjectId: string | undefined }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { key: decisionGroup, statuses: decisionStatuses } = ruleDecisionGroup(searchParams.get('group'));
  const decisionFilter = DECISION_GROUPS.find(entry => entry.key === decisionGroup);
  const decisionsQuery = useFactoryDecisionHistory(factoryProjectId, decisionGroup, decisionStatuses);
  const retryDecision = useFactoryDecisionAction(factoryProjectId, 'retry');
  const approveDecision = useFactoryDecisionAction(factoryProjectId, 'approve');
  const dismissDecision = useFactoryDecisionAction(factoryProjectId, 'dismiss');
  const mutationError = [retryDecision, approveDecision, dismissDecision].find(mutation => mutation.isError)?.error;

  if (decisionsQuery.isError) {
    const message =
      decisionsQuery.error instanceof Error ? decisionsQuery.error.message : 'Unable to load rule decisions.';
    return <Notice variant="destructive">{message}</Notice>;
  }

  const decisions = decisionsQuery.data?.pages.flatMap(page => page.decisions) ?? [];
  const nowMs = Date.now();
  const hasDecisionFilter = decisionGroup !== 'all';

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2" aria-labelledby="rule-decisions-heading">
      <div className="flex flex-col gap-2 lg:flex-row lg:flex-wrap lg:items-center lg:justify-between">
        <Txt tone="ink" as="h2" variant="column" className="m-0" id="rule-decisions-heading">
          Rule decisions
        </Txt>
        <div className="w-full lg:hidden">
          <Select
            value={decisionGroup}
            onValueChange={group => setSearchParams(group === 'all' ? {} : { group }, { replace: true })}
          >
            <SelectTrigger size="sm" aria-label="Rule decision filter" className="w-full">
              {decisionFilter?.label ?? 'All effects'}
            </SelectTrigger>
            <SelectContent>
              {DECISION_GROUPS.map(entry => (
                <SelectItem key={entry.key} value={entry.key}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <ButtonsGroup size="sm" className="hidden lg:flex" role="group" aria-label="Rule decision filter">
          {DECISION_GROUPS.map(entry => {
            const Icon = entry.icon;
            return (
              <Button
                icon={<Icon />}
                key={entry.key}
                variant={decisionGroup === entry.key ? 'primary' : 'default'}
                aria-pressed={decisionGroup === entry.key}
                onClick={() => setSearchParams(entry.key === 'all' ? {} : { group: entry.key }, { replace: true })}
              >
                {entry.label}
              </Button>
            );
          })}
        </ButtonsGroup>
      </div>

      {mutationError !== undefined && (
        <Notice variant="destructive">
          {mutationError instanceof Error ? mutationError.message : 'Rule action failed'}
        </Notice>
      )}

      {decisionsQuery.isPending ? (
        <RuleDecisionsSkeleton />
      ) : decisions.length === 0 ? (
        <EmptyState
          className="min-h-0 flex-1"
          as="h3"
          iconSlot={<IconFilter2 aria-hidden />}
          titleSlot={hasDecisionFilter ? 'No matching rule effects' : 'No rule effects yet'}
          descriptionSlot={
            hasDecisionFilter
              ? `No rule effects match the “${decisionFilter?.label ?? 'selected'}” filter.`
              : 'Durable rule effects will appear here when a rule queues work.'
          }
          actionSlot={
            hasDecisionFilter ? (
              <Button size="sm" onClick={() => setSearchParams({}, { replace: true })}>
                Show all effects
              </Button>
            ) : undefined
          }
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1" revealScrollbarOnHover={false}>
          <div className="flex flex-col gap-8 pt-2 pr-1">
            {groupByDay(decisions.map(decision => ({ decision, at: Date.parse(decision.createdAt) }))).map(day => (
              <section key={day.dayMs} className="flex flex-col gap-5">
                <DayHeading>{dayHeading(day.dayMs, nowMs)}</DayHeading>
                <ul className={RAIL_LIST}>
                  {day.items.map(({ decision }, index) => {
                    const { icon: StatusIcon, tone } = STATUS_STYLE[decision.status];
                    return (
                      <RailRow
                        key={decision.id}
                        connected={index < day.items.length - 1}
                        mark={<StatusIcon size={14} className={RAIL_MARK_TONE[tone]} aria-hidden />}
                      >
                        <DecisionRow
                          decision={decision}
                          retrying={retryDecision.isPending && retryDecision.variables === decision.id}
                          approving={approveDecision.isPending && approveDecision.variables === decision.id}
                          dismissing={dismissDecision.isPending && dismissDecision.variables === decision.id}
                          onRetry={() => retryDecision.mutate(decision.id)}
                          onApprove={() => approveDecision.mutate(decision.id)}
                          onDismiss={() => dismissDecision.mutate(decision.id)}
                        />
                      </RailRow>
                    );
                  })}
                </ul>
              </section>
            ))}
            <LoadMoreSentinel
              hasNextPage={decisionsQuery.hasNextPage}
              onLoadMore={() => decisionsQuery.fetchNextPage()}
              loaded={decisions.length}
              label="Load more effects"
            />
          </div>
        </ScrollArea>
      )}
    </section>
  );
}

function RuleDecisionsSkeleton() {
  return (
    <div role="status" aria-label="Loading rule decisions">
      <div aria-hidden className="flex flex-col gap-5 pt-2 pr-1">
        <DayHeading>
          <SkeletonText line="text-meta" className="w-16" />
        </DayHeading>
        <ul className={RAIL_LIST}>
          {Array.from({ length: 4 }, (_, index) => (
            <RailRow
              key={index}
              connected={index < 3}
              mark={<IconCircleDashed className="size-icon-xs text-muted-foreground" aria-hidden />}
            >
              <div className={cn('flex min-h-7 min-w-0 items-center gap-2 py-0.5', RAIL_ROW_BODY)}>
                <SkeletonText line="text-column" className="w-32" />
                <SkeletonText line="text-meta" className="h-4.5 w-16" />
                <div className="ml-auto shrink-0 pl-2">
                  <SkeletonText line="text-meta" className="w-12" />
                </div>
              </div>
            </RailRow>
          ))}
        </ul>
      </div>
    </div>
  );
}

function DecisionRow({
  decision,
  retrying,
  approving,
  dismissing,
  onRetry,
  onApprove,
  onDismiss,
}: {
  decision: FactoryDecisionSummary;
  retrying: boolean;
  approving: boolean;
  dismissing: boolean;
  onRetry: () => void;
  onApprove: () => void;
  onDismiss: () => void;
}) {
  const { tone, label, live } = STATUS_STYLE[decision.status];
  const progress = decision.completedAt
    ? `Completed ${relativeTime(decision.completedAt)}`
    : `Updated ${relativeTime(decision.updatedAt)}`;

  return (
    <div className={cn('flex min-h-7 min-w-0 items-center gap-2 py-0.5', RAIL_ROW_BODY)}>
      <Txt tone="ink" as="span" variant="column" className="shrink-0 truncate">
        {decision.type}
      </Txt>
      <Badge size="xs" variant={tone} emphasis="subtle" {...(live ? { indicator: 'pulse' as const } : {})}>
        {label}
      </Badge>
      {decision.attempts > 1 ? (
        <Badge
          size="xs"
          variant="neutral"
          emphasis="subtle"
          icon={<IconArrowsRepeatRightLeft aria-hidden />}
          title="Attempts"
        >
          {decision.attempts}
        </Badge>
      ) : null}
      {decision.lastError ? (
        <Txt tone="muted" as="span" variant="meta" className="min-w-0 flex-1 truncate" title={decision.lastError}>
          {decision.lastError}
        </Txt>
      ) : null}
      <div className="ml-auto flex shrink-0 items-center gap-2 pl-2">
        {decision.status === 'proposed' ? (
          <>
            <Button variant="ghost" size="sm" disabled={approving} onClick={onDismiss} loading={dismissing}>
              Dismiss
            </Button>
            <Button size="sm" disabled={dismissing} onClick={onApprove} loading={approving}>
              Run
            </Button>
          </>
        ) : decision.status === 'failed' && decision.canRetry ? (
          <Button size="sm" onClick={onRetry} loading={retrying}>
            Retry
          </Button>
        ) : null}
        <Txt
          as="time"
          variant="meta"
          tone="muted"
          font="mono"
          dateTime={decision.createdAt}
          className={cn('shrink-0')}
          title={progress}
        >
          {relativeTime(decision.createdAt)}
        </Txt>
      </div>
    </div>
  );
}
