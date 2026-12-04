import type {
  InstalledBoardInfo,
  IntakeDryRunResponse,
  IntakeOrderResponse,
  IntakeRerouteApplyResponse,
  IntakeRerouteResponse,
  IntakeRouteListResponse,
  IntakeSkippedResponse,
} from '@mastra/client-js';
import { Fragment } from 'react';
import type { ReactNode } from 'react';
import {
  AddRuleRow,
  BoardSettingsTabs,
  BoardStatsRow,
  CanvasFrame,
  CanvasToolbar,
  INTAKE_ORDER_ANCHOR,
  IntakeOrderList,
  IntakeOrderStatus,
  IntakeReorderButtons,
  NewRuleRow,
  OrderBoardCard,
  OrderCardHeader,
  SourceLinks,
  StackLink,
  TestInput,
  UnsavedPill,
  phaseName,
  readCanvasFocus,
  useBoardSettingsHost,
} from '..';
import type { BoardStats, CanvasFocus, RuleEvent } from '..';

import { ARRIVAL_EVENTS } from './arrival-events';
import { orderLines } from './order-lines';
import { RoutingOrderRuleList } from './routing-order-rule-list';
import type { RoutingPageShape } from './routing-page-shape';
import { RoutingRerouteNotice } from './routing-reroute-notice';
import { RoutingSourcesColumn } from './routing-sources-column';
import { useOrderDraft } from './use-order-draft';
import { Notice } from '@/ds/components/Notice';
import { Skeleton, SkeletonText } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

export interface RoutingPageProps {
  boardId: string;
  /** The order intake asks the project's boards in. */
  order: IntakeOrderResponse;
  /** The project's boards, from the catalog. */
  boards: readonly InstalledBoardInfo[];
  /** The project's rules; absent when they couldn't be read, so the boards list none and the page says so. */
  rules: IntakeRouteListResponse | undefined;
  /** What the saved rules filed in the last 30 days; absent, no counts show. */
  dryRun?: IntakeDryRunResponse;
  /** `dryRun` is still loading: the sources hold their counts' places. */
  dryRunPending?: boolean;
  /** What the rules skipped in the last 30 days; absent, no rule shows skips. */
  skipped?: IntakeSkippedResponse;
  /** The cards the current rules would now file elsewhere; absent, nothing offers to move them. */
  reroute?: IntakeRerouteResponse;
  /** What no board took, under the order: `RoutingNotRoutedCard` or one of its parts. */
  notRouted: ReactNode;
  /** The side panel for the focused rule, new rule or test (`readCanvasFocus`), which the host renders. */
  focusPanel?: ReactNode;
  /** Saves the intake order, the board keys first to last. */
  onSaveOrder: (boardKeys: string[]) => Promise<unknown>;
  /** Moves the cards `reroute` lists to the board they now belong on. */
  onApplyReroute: () => Promise<IntakeRerouteApplyResponse>;
}

/**
 * A board's routing: where new issues and pull requests come from, the order boards are asked in with each board's
 * rules for them, and what no board took. Mount it with a `key` per project: an unsaved order belongs to one.
 */
export function RoutingPageRoot({
  boardId,
  order,
  boards,
  rules,
  dryRun,
  dryRunPending = false,
  skipped,
  reroute,
  notRouted,
  focusPanel,
  onSaveOrder,
  onApplyReroute,
}: RoutingPageProps) {
  const host = useBoardSettingsHost();
  const focus = readCanvasFocus(host.searchParams);
  const go = (next?: CanvasFocus) => host.navigate(host.routingHref(boardId, { focus: next }));

  const draft = useOrderDraft(order, onSaveOrder);
  const { lines, filedByEvent } = orderLines({ rules: rules?.intakeRoutes, dryRun, skipped, boardKeys: draft.shown });

  const canEditRules = rules?.canEdit ?? false;
  const names = new Map(order.boards.map(board => [board.boardKey, board.name]));
  const stats = boardStats(dryRun, boardId);
  const newRule = focus && 'newRule' in focus ? focus.newRule : undefined;
  const newRuleBoard = newRule && (newRule.board ?? boardId);

  return (
    <RoutingLayout
      boardId={boardId}
      focusPanel={focusPanel}
      filed={filedByEvent}
      filedPending={dryRunPending}
      routeList={order.evaluator === 'route-list'}
      unsaved={
        order.canEdit &&
        draft.changed && (
          <UnsavedPill
            label="Order not saved"
            saveLabel="Save order"
            saving={draft.saving}
            onSave={draft.save}
            onDiscard={draft.discard}
          />
        )
      }
    >
      {!rules && <Notice variant="warning">Rules didn’t load.</Notice>}
      <RoutingRerouteNotice preview={reroute} canEdit={canEditRules} boardNames={names} onApply={onApplyReroute} />
      <IntakeOrderStatus order={order} changed={draft.changed} />
      {!draft.saved.includes(boardId) && (
        <Notice variant="info">Not in the intake order: new issues and pull requests never reach this board.</Notice>
      )}

      {/* The order, then what no board took: each card linked to the one before it. */}
      <div data-link-order className="flex flex-col">
        <IntakeOrderList
          boards={draft.shown}
          movable={draft.movable}
          onMove={draft.move}
          renderBoard={(boardKey, { index, dragging }) => {
            const current = boardKey === boardId;
            const name = names.get(boardKey) ?? boardKey;
            const board = boards.find(entry => entry.id === boardKey);
            return (
              <OrderBoardCard
                name={name}
                current={current}
                dragging={dragging}
                header={
                  <OrderCardHeader
                    name={name}
                    current={current}
                    place={index + 1}
                    grip={draft.movable}
                    dragging={dragging}
                    routingHref={host.routingHref(boardKey)}
                    rulesHref={host.configHref(boardKey)}
                    LinkComponent={host.LinkComponent}
                  >
                    {draft.sortable && (
                      <IntakeReorderButtons
                        earlier={draft.movable && index > 0}
                        later={draft.movable && index < draft.shown.length - 1}
                        onMove={by => draft.move(index, index + by)}
                      />
                    )}
                  </OrderCardHeader>
                }
              >
                <RoutingOrderRuleList
                  name={name}
                  lines={lines?.get(boardKey)}
                  board={board}
                  last={index === draft.shown.length - 1}
                  onOpenRule={routeId => go({ rule: routeId })}
                >
                  {newRule && newRuleBoard === boardKey && (
                    <NewRuleRow phase={newRule.into && phaseName(board, newRule.into)} />
                  )}
                  {current && stats && <BoardStatsRow stats={stats} />}
                  {current && canEditRules && newRuleBoard !== boardKey && (
                    <AddRuleRow onAdd={() => go({ newRule: { board: boardKey } })} />
                  )}
                </RoutingOrderRuleList>
              </OrderBoardCard>
            );
          }}
        />
        {draft.shown.length > 0 && <StackLink />}
        {notRouted}
      </div>
    </RoutingLayout>
  );
}

/** The routing page's frame: tabs, the focused panel, the test input, the sources and the intake order's column. */
function RoutingLayout({
  boardId,
  focusPanel,
  filed,
  filedPending,
  routeList,
  unsaved,
  testDisabled = false,
  children,
}: {
  boardId: string;
  focusPanel: ReactNode;
  /** Cards filed per trigger in the last 30 days; absent, the sources show no counts. */
  filed?: ReadonlyMap<RuleEvent, number>;
  /** The counts are still loading. */
  filedPending?: boolean;
  routeList: boolean;
  /** The unsaved order's bar. */
  unsaved?: ReactNode;
  /** The test bar holds its place without taking input, while the order loads, so nothing typed is lost to the swap. */
  testDisabled?: boolean;
  children: ReactNode;
}) {
  const host = useBoardSettingsHost();
  const focus = readCanvasFocus(host.searchParams);
  const go = (next?: CanvasFocus) => host.navigate(host.routingHref(boardId, { focus: next }));
  const testSubject = focus && 'test' in focus ? focus.test : undefined;

  return (
    <CanvasFrame
      label="Routing"
      tabs={<BoardSettingsTabs boardId={boardId} active="routing" />}
      panel={focus ? { content: focusPanel, onClose: () => go() } : undefined}
      bar={
        <>
          {unsaved}
          <CanvasToolbar>
            <TestInput
              key={testSubject}
              defaultValue={testSubject}
              disabled={testDisabled}
              onTest={subject => go({ test: subject })}
            />
          </CanvasToolbar>
        </>
      }
    >
      <div className="relative mx-auto flex w-max items-start gap-16 max-sm:w-full max-sm:flex-col max-sm:gap-10">
        <RoutingSourcesColumn filed={filed} filedPending={filedPending} routeList={routeList} />

        <section
          id={INTAKE_ORDER_ANCHOR}
          aria-label="Intake order"
          className="flex w-115 shrink-0 scroll-mt-4 flex-col gap-3 max-sm:w-full"
        >
          <Txt as="h2" variant="column" tone="muted" className="flex h-5 items-center">
            Intake order
          </Txt>
          {children}
        </section>
        <SourceLinks />
      </div>
    </CanvasFrame>
  );
}

/**
 * The routing page while the intake order and the rules load, in the shape it had last time (`routingPageShape`): its
 * notices, then each order card with its rows, linked to what no board took under them, and the sources holding their
 * counts' places. Without a shape, one card with a row per arrival trigger and Add rule.
 */
export function RoutingPageSkeleton({
  boardId,
  notRouted,
  focusPanel,
  shape = DEFAULT_SHAPE,
}: {
  boardId: string;
  notRouted: ReactNode;
  focusPanel?: ReactNode;
  shape?: RoutingPageShape;
}) {
  return (
    <RoutingLayout boardId={boardId} focusPanel={focusPanel} filedPending routeList={false} testDisabled>
      {shape.notices.map((lines, index) => (
        <NoticeSkeleton key={index} lines={lines} />
      ))}
      <div data-link-order className="flex flex-col">
        <div role="status" aria-label="Loading intake order" className="contents">
          <div aria-hidden className="contents">
            {shape.cards.map((rows, index) => (
              <Fragment key={index}>
                {index > 0 && <StackLink />}
                <OrderBoardCardSkeleton rows={rows} current={index === shape.current} />
              </Fragment>
            ))}
            {shape.cards.length > 0 && <StackLink />}
          </div>
        </div>
        {notRouted}
      </div>
    </RoutingLayout>
  );
}

const DEFAULT_SHAPE: RoutingPageShape = { notices: [], cards: [ARRIVAL_EVENTS.length + 1], current: 0 };

/** A notice's place while what it says loads: its box, as tall as its lines. */
function NoticeSkeleton({ lines }: { lines: number }) {
  return (
    <div aria-hidden className="relative rounded-lg p-3 text-body-sm">
      <Skeleton className="absolute inset-0 rounded-lg" />
      <span className="invisible flex flex-col gap-1">
        {Array.from({ length: lines }, (_, index) => (
          <span key={index}>&nbsp;</span>
        ))}
      </span>
    </div>
  );
}

/** An order card while the order loads: its frame, header and its rows. */
function OrderBoardCardSkeleton({ rows, current }: { rows: number; current: boolean }) {
  return (
    <div
      className={cn(
        raisedSurfaceStyle,
        'flex flex-col gap-1.75 rounded-2xl px-3.25 pt-2.75 pb-3',
        current && 'outline -outline-offset-1 outline-foreground',
      )}
    >
      <div className="flex min-h-5.5 items-center gap-2">
        <Skeleton className="size-4 shrink-0 rounded-lg" />
        <SkeletonText line="text-card-title-strong" className="w-24" />
        <span className="flex-1" />
        <SkeletonText line="text-caption" className="h-3 w-14" />
      </div>
      <hr className="border-border" />
      <ul className="flex flex-col gap-0.5">
        {Array.from({ length: rows }, (_, index) => (
          <li key={index} className="flex h-5.5 items-center gap-1.5">
            <Skeleton className="size-icon-xs shrink-0 rounded-full" />
            <SkeletonText line="text-caption" className={cn('h-3', index % 2 ? 'w-36' : 'w-44')} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The routing page when the intake order didn't load, with what no board took under it. */
export function RoutingPageError({
  boardId,
  notRouted,
  focusPanel,
}: {
  boardId: string;
  notRouted: ReactNode;
  focusPanel?: ReactNode;
}) {
  return (
    <RoutingLayout boardId={boardId} focusPanel={focusPanel} routeList={false}>
      <Notice variant="destructive">The intake order didn’t load.</Notice>
      <div data-link-order className="flex flex-col">
        {notRouted}
      </div>
    </RoutingLayout>
  );
}

/** How the board fared in the dry run; undefined until it has run or when the board isn't in it. */
function boardStats(dryRun: IntakeDryRunResponse | undefined, boardKey: string): BoardStats | undefined {
  const run = dryRun?.boards.find(board => board.boardKey === boardKey);
  if (!dryRun || !run) return undefined;
  return {
    sampled: dryRun.sampled,
    takes: run.takes.length,
    lost: run.lostTo.reduce((sum, entry) => sum + entry.keys.length, 0),
  };
}
