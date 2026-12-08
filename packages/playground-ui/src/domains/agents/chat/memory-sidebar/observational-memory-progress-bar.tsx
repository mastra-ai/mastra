import type { ObservationalMemoryRoleSettings } from './lib/observational-memory-settings';
import { InfoTooltip, Tooltip, TooltipContent, TooltipTrigger } from '@/ds/components/Tooltip';
import { Txt } from '@/ds/components/Txt';
import { useElapsedTime } from '@/hooks/use-elapsed-time';
import { cn } from '@/utils/cn';
import { formatElapsed } from '@/utils/duration';

const formatTokens = (n: number) => {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 100_000) return `${(n / 1000).toFixed(0)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return Math.round(n).toString();
};

const fillColor = (percentage: number, isProcessing: boolean) => {
  if (isProcessing) return 'bg-info-subtle';
  if (percentage >= 60) return 'bg-info-indicator';
  return 'bg-success-indicator';
};

export interface ObservationalMemoryProgressBarProps {
  /** The window this bar measures, e.g. "Messages". */
  label: string;
  /** What the role is doing once the window is full, e.g. "observing". */
  activeLabel: string;
  /** The role whose settings the tooltip shows, e.g. "Observer". */
  settingsOwner: string;
  tokens: number;
  threshold: number;
  /** The role is at work: a full window then shows how long it has been running. */
  isActive: boolean;
  settings: ObservationalMemoryRoleSettings;
  /** The budget shared with the other window in adaptive mode; 0 otherwise. */
  totalBudget: number;
}

/** How full one observational memory window is, with the settings of the role that empties it. */
export function ObservationalMemoryProgressBar({
  label,
  activeLabel,
  settingsOwner,
  tokens,
  threshold,
  isActive,
  settings,
  totalBudget,
}: ObservationalMemoryProgressBarProps) {
  const { model, routing, baseThreshold } = settings;
  const isAdaptive = baseThreshold !== undefined;
  const percentage = threshold > 0 ? Math.min(100, Math.max(0, (tokens / threshold) * 100)) : 0;
  const isProcessing = isActive && percentage >= 100;
  const elapsed = useElapsedTime(isProcessing);
  const showAdaptiveLabel = isAdaptive && percentage >= 100 && !isProcessing && tokens < baseThreshold;
  const restingReadout = showAdaptiveLabel ? 'adaptive' : `${Math.round(percentage)}%`;
  const readout = isProcessing ? (
    <>
      {activeLabel}{' '}
      <Txt as="span" variant="meta" font="mono">
        {formatElapsed(elapsed)}
      </Txt>
    </>
  ) : (
    restingReadout
  );
  const readoutClassName = cn(
    'pointer-events-none absolute inset-0 flex items-center',
    isProcessing ? 'justify-start pl-2' : 'justify-center',
  );

  return (
    <div className="min-w-0 flex-1">
      <div className="mb-1 flex h-4 items-center gap-1">
        <Txt as="span" variant="eyebrow" tone="muted">
          {label}
        </Txt>
        <InfoTooltip aria-label={`${settingsOwner} settings`} contentClassName="max-w-xs">
          <div className="space-y-1.5">
            <Txt as="p" variant="column" tone="ink">
              {settingsOwner} Settings
            </Txt>
            <div className="space-y-0.5">
              <Txt as="p" variant="caption">
                <span className="text-muted-foreground">Model:</span>{' '}
                <span className="text-foreground">{model || 'not configured'}</span>
              </Txt>
              {routing?.length ? (
                <div>
                  <Txt as="span" variant="caption" tone="muted">
                    Routing:
                  </Txt>
                  <div className="mt-0.5 space-y-0.5 pl-2">
                    {routing.map(route => (
                      <Txt as="p" variant="caption" tone="ink" key={`${route.upTo}-${route.model}`}>
                        ≤{formatTokens(route.upTo)} → {route.model}
                      </Txt>
                    ))}
                  </div>
                </div>
              ) : (
                <Txt as="p" variant="caption">
                  <span className="text-muted-foreground">Threshold:</span>{' '}
                  <span className="text-foreground">{formatTokens(baseThreshold ?? threshold)} tokens</span>
                </Txt>
              )}
              {isAdaptive && (
                <Txt as="p" variant="caption">
                  <span className="text-muted-foreground">Mode:</span>{' '}
                  <span className="text-badge-amber-indicator">Adaptive</span>{' '}
                  <span className="text-muted-foreground">({formatTokens(totalBudget)} shared budget)</span>
                </Txt>
              )}
            </div>
          </div>
        </InfoTooltip>
      </div>

      <div className="flex items-stretch">
        <div
          className={cn('relative h-5 flex-1 overflow-hidden rounded-l', isProcessing ? 'bg-transparent' : 'bg-muted')}
        >
          <div
            className={cn('h-full transition-all', fillColor(percentage, isProcessing))}
            style={{ width: `${percentage}%` }}
          />
          <span
            className={cn(readoutClassName, isProcessing ? 'text-info-subtle-foreground' : 'text-muted-foreground')}
          >
            <Txt as="span" variant="meta">
              {readout}
            </Txt>
          </span>
          <span
            className={cn(readoutClassName, isProcessing ? 'text-info-subtle-foreground' : 'text-background')}
            style={{ clipPath: `inset(0 ${100 - percentage}% 0 0)` }}
          >
            <Txt as="span" variant="meta">
              {readout}
            </Txt>
          </span>
        </div>

        <span
          className={cn(
            '-ml-px flex items-center gap-1 rounded-r px-1.5 whitespace-nowrap tabular-nums',
            isProcessing ? 'bg-info-subtle text-info-subtle-foreground' : 'bg-fill text-muted-foreground',
          )}
        >
          <Txt as="span" variant="meta">
            {formatTokens(tokens)}
          </Txt>
          <Txt as="span" variant="meta" tone={isProcessing ? 'info' : 'muted'}>
            /{formatTokens(threshold)}
          </Txt>
          {isAdaptive && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="cursor-help text-badge-amber-indicator">
                  <Txt as="span" variant="meta">
                    ({formatTokens(baseThreshold)})
                  </Txt>
                </span>
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-xs">
                <Txt as="p" variant="caption">
                  <span className="text-badge-amber-indicator">{formatTokens(baseThreshold)}</span>
                  <span className="text-muted-foreground"> is the configured threshold. </span>
                  <span className="text-foreground">
                    Adaptive mode shares a {formatTokens(totalBudget)} token budget between messages and observations.
                  </span>
                </Txt>
              </TooltipContent>
            </Tooltip>
          )}
        </span>
      </div>
    </div>
  );
}
