import { agentGlyph } from '@/ds/components/AgentIndicator';
import { Txt } from '@/ds/components/Txt';
import { Icon } from '@/ds/icons/Icon';
import { cn } from '@/lib/utils';

const AgentGlyph = agentGlyph('idle');

/** Radius of the ears' curve, where the tab's sides leave the pill's bottom edge. */
const EAR_RADIUS = 8;
/** The ear's box: its curve, plus the 1px rim it hands over to the tab's side. */
const EAR_BOX = EAR_RADIUS + 1;
/**
 * The fill: the box less a quarter disc centered on its bottom outer corner. Its top row covers the pill's rim
 * under the tab, so the two read as one surface.
 */
const EAR_FILL = `M0 0H${EAR_BOX}V${EAR_BOX}H${EAR_RADIUS}A${EAR_RADIUS} ${EAR_RADIUS} 0 0 0 0 1Z`;
/** The rim, on the fill's side of the curve like the pill's inset one: it leaves the pill's rim and runs down the side. */
const EAR_RIM = `M0 .5A${EAR_RADIUS + 0.5} ${EAR_RADIUS + 0.5} 0 0 1 ${EAR_RADIUS + 0.5} ${EAR_BOX}`;

/** One of the tab's concave corners, Mastra's inverted radius. The end one is the start one mirrored. */
function StageAgentEar({ side }: { side: 'start' | 'end' }) {
  return (
    <svg
      aria-hidden
      width={EAR_BOX}
      height={EAR_BOX}
      viewBox={`0 0 ${EAR_BOX} ${EAR_BOX}`}
      // Offsets count from the tab's padding box, inside its 1px side rim: one box out puts the ear's last column
      // over that rim, which goes on from where the curve ends.
      style={side === 'start' ? { left: -EAR_BOX } : { right: -EAR_BOX }}
      className={cn('absolute top-0', side === 'end' && '-scale-x-100')}
    >
      <path d={EAR_FILL} className="fill-card" />
      <path d={EAR_RIM} fill="none" strokeWidth={1} className="stroke-surface-rim" />
    </svg>
  );
}

/**
 * The agent working the card, in a tab hanging from the stage pill's bottom edge, centered. Hidden from screen
 * readers: the stage trigger names the agent as its description. Its parent is the pill, positioned.
 */
export function CardStageAgent({ agent }: { agent: string }) {
  return (
    <div
      aria-hidden
      // A long name truncates; hovering the tab reads it whole.
      title={agent}
      className={cn(
        // Overlaps the pill's bottom rim by a pixel, so the surfaces join without a line.
        'absolute top-[calc(100%-1px)] left-1/2 flex h-5.5 -translate-x-1/2 items-center gap-1 px-2',
        // Clear of the pill's rounded ends, ears included.
        'max-w-[calc(100%-3rem)]',
        'rounded-b-lg border-x border-b border-surface-rim bg-card',
        'transition-opacity motion-reduce:transition-none starting:opacity-0',
      )}
    >
      <StageAgentEar side="start" />
      <StageAgentEar side="end" />
      <Icon size="xs" tone="muted">
        <AgentGlyph />
      </Icon>
      <Txt as="span" variant="caption" tone="muted" truncate className="min-w-0">
        {agent}
      </Txt>
    </div>
  );
}
