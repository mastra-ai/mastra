import { useContext } from 'react';
import type { ReactNode } from 'react';
import { StepsHeadingContext } from './steps-context';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';
import { transitions } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

export type StepProps = {
  title: ReactNode;
  /** One or two lines under the title. */
  description?: ReactNode;
  /** Sits at the end of the title row: a docs link, a toggle. */
  action?: ReactNode;
  /** Swaps the number for a check. */
  done?: boolean;
  /** The step the person is on: a filled marker, and `aria-current="step"`. */
  current?: boolean;
  className?: string;
  children?: ReactNode;
};

function markerTone(done: boolean | undefined, current: boolean | undefined) {
  if (done) return 'bg-success-indicator/18 text-success-indicator';
  if (current) return 'bg-foreground text-background';
  return 'bg-fill text-foreground';
}

export type StepMarkerProps = {
  /** The step's number. Leave it out inside `Steps`, which counts its steps itself. */
  number?: number;
  /** Swaps the number for a check. */
  done?: boolean;
  /** The step the person is on: a filled marker. */
  current?: boolean;
};

/**
 * The round marker of a step: its number, a check once done, filled while current. `Steps.Step` draws one; use
 * it on its own beside a link that walks a person through steps, such as a sidebar of sections.
 */
export function StepMarker({ number, done, current }: StepMarkerProps) {
  return (
    <span
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-full',
        transitions.colors,
        markerTone(done, current),
      )}
    >
      {done ? (
        <IconCheckmark2Medium className="size-icon-sm" aria-label="Done" />
      ) : number === undefined ? (
        <Txt as="span" variant="column" className="before:content-[counter(ds-step)]" aria-hidden />
      ) : (
        <Txt as="span" variant="column">
          {number}
        </Txt>
      )}
    </span>
  );
}

export function Step({ title, description, action, done, current, className, children }: StepProps) {
  const headingLevel = useContext(StepsHeadingContext);

  return (
    <li
      aria-current={current ? 'step' : undefined}
      className={cn('group/step grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-4 [counter-increment:ds-step]', className)}
    >
      <div className="flex flex-col items-center">
        <StepMarker done={done} current={current} />
        <span aria-hidden className="w-px flex-1 bg-border group-last/step:hidden" />
      </div>

      <div className="flex min-w-0 flex-col gap-2 pb-6 group-last/step:pb-0">
        {/* The title row is as tall as the marker, 2px more than its line on each side: with those 2px the
            description sits the 4px under the title that every title keeps over its description. */}
        <div className="flex flex-col gap-0.5">
          {/* As tall as the marker, so a one-line title centers on it. */}
          <div className="flex min-h-6 flex-wrap items-center justify-between gap-x-6 gap-y-2">
            <Txt as={headingLevel === 2 ? 'h2' : 'h3'} variant="label" tone="ink" className="text-pretty">
              {title}
            </Txt>
            {action != null ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
          </div>
          {description != null ? (
            <Txt as="p" variant="caption" tone="muted" className="max-w-[70ch] text-pretty">
              {description}
            </Txt>
          ) : null}
        </div>
        {children}
      </div>
    </li>
  );
}
