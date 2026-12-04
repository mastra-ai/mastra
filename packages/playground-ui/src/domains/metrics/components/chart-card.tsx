import { isValidElement } from 'react';
import type { ElementType, ReactElement, ReactNode } from 'react';
import { updatingFade, useCardUpdating } from './card-updating-context';
import { MetricsCard } from '@/ds/components/MetricsCard';
import type {
  MetricsCardDragHandleProps,
  MetricsCardTitleMenuProps,
  MetricsCardTotalPart,
} from '@/ds/components/MetricsCard';
import { IconExpand45 } from '@/ds/icons/central/IconExpand45';
import { passwordManagerOptOutProps } from '@/ds/primitives/password-manager-autofill';
import type { LinkComponentProps } from '@/lib/framework';
import { cn } from '@/lib/utils';

/** What `LinkComponent` gets: anchor props, with `href` always set. */
type ChartCardLinkProps = LinkComponentProps & { href: string };

export type ChartCardProps<V extends string = string> = {
  /**
   * Card layout. `default` and `compact` share one header: the title, and `total` on the right.
   * - `default`: a 240px body.
   * - `compact`: one card height, so cards in a grid line up; the chart fills what the toolbar
   *   leaves. For small cards in a grid.
   * - `hero`: one large chart that is the page's subject (an explorer): the title as a label over
   *   a large `total`, with `change` beside it, and `actions` always shown. The body is as tall
   *   as its content.
   */
  variant?: 'default' | 'compact' | 'hero';
  title: string;
  /**
   * Makes the title a link, marked by an expand icon, to a fuller view of the chart (e.g. the
   * chart in an explorer). Ignored with `titleMenu` and on `hero` cards.
   */
  href?: string;
  /** Renders `href` links, e.g. the app's router link; it gets anchor props. Default `a`. */
  LinkComponent?: ElementType<ChartCardLinkProps>;
  /**
   * Makes the title a dropdown of the card's views (e.g. "Agent latency", "Tool latency"), in
   * place of tabs. `title` is the picked view's label. Ignored on `hero` cards.
   */
  titleMenu?: Omit<MetricsCardTitleMenuProps<V>, 'title' | 'className'>;
  /** A grip left of the title that drags the card, e.g. while a dashboard is being arranged. Ignored on `hero` cards. */
  dragHandle?: MetricsCardDragHandleProps;
  /**
   * Makes a plain title editable in place: it reads as the title until hovered or focused. Enter or
   * blur commits the trimmed title, when it changed; Escape reverts. The caller stores it and passes
   * it back as `title`. Ignored with `titleMenu` or `href`, and on `hero` cards.
   */
  onTitleChange?: (title: string) => void;
  /**
   * The card's headline number: right of the title, or the large value on `hero` cards. A card
   * charting a few different things can pass one total each, marked with its series' color. While
   * the host loads it, `<ChartCardTotalSkeleton />` holds its place and the card stays mounted
   * (`default` and `compact` cards; `ChartCardSkeleton` renders a loading card of any variant).
   */
  total?: string | readonly MetricsCardTotalPart[] | ReactElement;
  /** `hero` cards: the change against the previous period, e.g. "+71.4%". */
  change?: string;
  /**
   * Top-bar buttons, e.g. "View in traces": `MetricsCard.Action`s, each deciding whether it waits
   * for the card's hover (e.g. `onCardHover`) or stays in view, e.g. a pinned widget's unpin button.
   */
  actions?: ReactNode;
  /**
   * Legend and controls above the body; they stay in every state. Pass `false` or `null` while
   * there's nothing to show yet, and the row keeps its height.
   */
  toolbar?: ReactNode;
  /**
   * `default` cards. `fixed` (default): a chart, at least 240px high in every state and filling
   * the card when the card is taller (a grid row). `fit`: at least that high, and as tall as the
   * content needs, for lists that grow with "Show more".
   */
  bodyHeight?: 'fixed' | 'fit';
  className?: string;
  children: ReactNode;
};

/**
 * Pure layout for a metrics chart card. The body has a fixed height, so the loading,
 * error, empty and loaded states take the same room and nothing shifts around the card. While the
 * host loads its total, it renders `ChartCardSkeleton`, or passes `<ChartCardTotalSkeleton />` as the
 * total to keep the card mounted; while it loads newer figures over the ones shown, it wraps the card
 * in `CardUpdating`.
 */
export function ChartCard<V extends string = string>({ total, change, ...layout }: ChartCardProps<V>) {
  const fade = updatingFade(useCardUpdating());
  if (layout.variant === 'hero') {
    return (
      <ChartCardFrame
        {...layout}
        heading={
          <MetricsCard.Headline
            label={layout.title}
            value={typeof total === 'string' ? total : '—'}
            change={change}
            className={fade}
          />
        }
      />
    );
  }
  return (
    <ChartCardFrame {...layout} heading={<ChartCardHeading {...layout} />} total={<ChartCardTotal total={total} />} />
  );
}

/** The total right of the title: the host's figure, or the part it passes in its place. */
function ChartCardTotal({ total }: Pick<ChartCardProps, 'total'>) {
  const fade = updatingFade(useCardUpdating());
  if (total === undefined) return null;
  if (isValidElement(total)) return total;
  return <MetricsCard.Total value={total} className={fade} />;
}

/** The total's place while the host loads it, on a card that stays mounted: `<ChartCard total={<ChartCardTotalSkeleton />}>`. */
export function ChartCardTotalSkeleton() {
  return <MetricsCard.Total value="" isLoading className={updatingFade(useCardUpdating())} />;
}

export type ChartCardSkeletonProps<V extends string = string> = Omit<ChartCardProps<V>, 'total' | 'change'>;

/** A `ChartCard` whose total is still loading: a skeleton in its place. Its body is the host's, e.g. a chart's own skeleton. */
export function ChartCardSkeleton<V extends string = string>(layout: ChartCardSkeletonProps<V>) {
  const fade = updatingFade(useCardUpdating());
  if (layout.variant === 'hero') {
    return (
      <ChartCardFrame
        {...layout}
        heading={<MetricsCard.Headline label={layout.title} value="—" isLoading className={fade} />}
      />
    );
  }
  return <ChartCardFrame {...layout} heading={<ChartCardHeading {...layout} />} total={<ChartCardTotalSkeleton />} />;
}

type ChartCardFrameProps = Pick<
  ChartCardProps,
  'variant' | 'actions' | 'toolbar' | 'bodyHeight' | 'className' | 'children'
> & {
  /** The top bar's start: the title, or the headline on `hero` cards. */
  heading: ReactNode;
  /** The top bar's end, after the actions. */
  total?: ReactNode;
};

/** The card around the heading, actions, total, toolbar and body. */
function ChartCardFrame({
  variant = 'default',
  heading,
  total,
  actions,
  toolbar,
  bodyHeight = 'fixed',
  className,
  children,
}: ChartCardFrameProps) {
  const fade = updatingFade(useCardUpdating());
  const compact = variant === 'compact';
  const hero = variant === 'hero';
  const chart = !hero && bodyHeight === 'fixed';
  return (
    <MetricsCard
      className={cn(
        'min-h-0! min-w-0! grid-cols-1',
        // No legend over a chart that is loading or has nothing to show; it keeps its room.
        '[&:has([data-slot=chart-skeleton])_[data-slot=chart-legend]]:invisible',
        '[&:has([data-chart-empty])_[data-slot=chart-legend]]:invisible',
        compact && 'h-84',
        className,
      )}
    >
      <MetricsCard.TopBar>
        {heading}
        {actions && <MetricsCard.Actions className={cn(hero && 'my-0 self-center')}>{actions}</MetricsCard.Actions>}
        {total}
      </MetricsCard.TopBar>
      <MetricsCard.Content className={cn('flex flex-col gap-4 overflow-visible', compact && 'min-h-0')}>
        {/* A card with a toolbar keeps its row while the toolbar is empty (`false` or `null` while
            loading, empty or on error), so its plot starts where its neighbours' do. A card that
            passes no toolbar (a legend drawn by the chart itself) gets no row. */}
        {toolbar || (chart && toolbar !== undefined && <div aria-hidden className="min-h-6" />)}
        <div
          className={cn(
            'relative flex min-h-0 min-w-0 flex-col',
            // A chart fills the card, so a card stretched to its row's height draws a taller chart, not a gap.
            bodyClass(variant, bodyHeight),
            fade,
          )}
        >
          {children}
        </div>
      </MetricsCard.Content>
    </MetricsCard>
  );
}

/** The body's height: compact cards fill what the toolbar leaves; charts fill the card, at least 240px. */
function bodyClass(variant: ChartCardProps['variant'], bodyHeight: ChartCardProps['bodyHeight']) {
  if (variant === 'compact') return 'flex-1';
  if (variant === 'hero') return undefined;
  if (bodyHeight === 'fit') return 'min-h-60';
  return 'min-h-60 flex-1';
}

/** The title, after the drag handle when there is one. */
function ChartCardHeading<V extends string>({
  title,
  href,
  LinkComponent,
  titleMenu,
  dragHandle,
  onTitleChange,
}: Pick<ChartCardProps<V>, 'title' | 'href' | 'LinkComponent' | 'titleMenu' | 'dragHandle' | 'onTitleChange'>) {
  const heading = { title, href, LinkComponent, titleMenu, onTitleChange };
  if (!dragHandle) return <ChartCardTitle {...heading} />;
  // One wrapper, so the top bar stretches it as its first child rather than the handle.
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <MetricsCard.DragHandle {...dragHandle} />
      <ChartCardTitle {...heading} />
    </div>
  );
}

/** The title: a view menu, a link to a fuller view, editable, or plain. */
function ChartCardTitle<V extends string>({
  title,
  href,
  LinkComponent,
  titleMenu,
  onTitleChange,
}: Pick<ChartCardProps<V>, 'title' | 'href' | 'LinkComponent' | 'titleMenu' | 'onTitleChange'>) {
  if (titleMenu) return <MetricsCard.TitleMenu title={title} {...titleMenu} />;
  if (href) {
    return (
      <h3 className="flex">
        <ChartCardTitleLink href={href} LinkComponent={LinkComponent}>
          {title}
        </ChartCardTitleLink>
      </h3>
    );
  }
  if (onTitleChange) return <ChartCardTitleInput title={title} onTitleChange={onTitleChange} />;
  return <MetricsCard.Title>{title}</MetricsCard.Title>;
}

/**
 * The title as an input that looks like it until hovered or focused. Uncontrolled, so blur is the one
 * exit: Enter blurs, Escape restores the title first, blur commits. Keyed on `title`, so a title the
 * caller changes replaces what's typed.
 */
function ChartCardTitleInput({ title, onTitleChange }: { title: string; onTitleChange: (title: string) => void }) {
  return (
    <h3 className="flex min-w-0">
      <input
        key={title}
        aria-label="Widget title"
        defaultValue={title}
        {...passwordManagerOptOutProps}
        onBlur={event => {
          const next = event.currentTarget.value.trim();
          event.currentTarget.value = next;
          if (next !== title) onTitleChange(next);
        }}
        onKeyDown={event => {
          if (event.key === 'Escape') event.currentTarget.value = title;
          if (event.key === 'Enter' || event.key === 'Escape') {
            event.preventDefault();
            event.currentTarget.blur();
          }
        }}
        className={cn(
          // The link's box, so the text sits where a plain title's does.
          '-mx-1.5 -my-0.5 field-sizing-content min-w-12 truncate rounded-md bg-transparent px-1.5 py-0.5',
          'text-body zoom-safe-text font-medium text-foreground',
          // An outline takes no room, so showing it moves nothing.
          'outline-1 -outline-offset-1 outline-transparent outline-dashed hover:outline-border-strong focus:outline-border-focus',
        )}
      />
    </h3>
  );
}

/** The title as a link to a fuller view, with an expand icon after it; hover fills its own box, not the row. */
function ChartCardTitleLink({
  href,
  LinkComponent,
  children,
}: {
  href: string;
  LinkComponent?: ElementType<ChartCardLinkProps>;
  children: string;
}) {
  const Anchor = LinkComponent ?? 'a';
  return (
    <Anchor
      href={href}
      className={cn(
        '-mx-1.5 -my-0.5 inline-flex items-center gap-1.5 rounded-md px-1.5 py-0.5 text-subheading text-foreground hover:bg-fill-subtle',
        'focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-border-focus focus-visible:outline-solid',
      )}
    >
      {children}
      <IconExpand45 aria-hidden className="size-icon-sm text-muted-foreground" />
    </Anchor>
  );
}
