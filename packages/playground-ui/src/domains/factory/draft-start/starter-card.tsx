import { useId } from 'react';
import type { CSSProperties } from 'react';

import { usePromptButton } from '../session/thread/chat/hooks/usePromptButton';
import { StarterArt } from './starter-art';
import { starterCellClasses } from './starter-grid';
import type { StarterPrompt } from './starter-prompts';
import './starter-card.css';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRight } from '@/ds/icons/central/IconArrowRight';
import { textStyle } from '@/ds/primitives/text';
import { cn } from '@/utils/cn';

interface StaggerStyle extends CSSProperties {
  '--i': number;
}

export function StarterCard({ starter, index, count }: { starter: StarterPrompt; index: number; count: number }) {
  const promptButton = usePromptButton(starter.prompt);
  const labelId = useId();
  const valueId = useId();
  const stagger: StaggerStyle = { '--i': index };
  return (
    <li
      className={cn(
        'starter-enter group/starter relative flex min-w-0 flex-col overflow-hidden bg-card p-3 shadow-raised transition-shadow duration-fast ease-out-custom hover:z-10 hover:shadow-overlay hover:[--surface-rim:var(--border-hover)] motion-reduce:transition-none sm:p-4 dark:bg-muted',
        'has-[:focus-visible]:z-10 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-border-focus has-[:focus-visible]:outline-solid',
        starterCellClasses(index, count),
      )}
      style={stagger}
    >
      <StarterArt kind={starter.kind} />
      <span id={labelId} className={cn(textStyle({ variant: 'body-sm', tone: 'muted', truncate: true }), 'sm:pr-16')}>
        {starter.label}
      </span>
      <span id={valueId} className="mt-1 flex min-w-0 items-baseline gap-1.5 sm:pr-16">
        <span
          className={cn(
            textStyle({ variant: 'display', font: 'display', tone: 'ink', numeric: true }),
            'leading-none font-light tracking-tight',
          )}
        >
          {starter.value.toLocaleString()}
        </span>
        {starter.unit && (
          <Txt as="span" variant="body-sm" tone="muted">
            {starter.unit}
          </Txt>
        )}
      </span>
      <button
        type="button"
        aria-describedby={`${labelId} ${valueId}`}
        {...promptButton}
        className={cn(
          textStyle({ variant: 'body-sm', tone: 'ink' }),
          "mt-auto flex cursor-pointer items-center gap-1 pt-2 text-left font-medium after:absolute after:inset-0 after:content-[''] focus-visible:outline-none",
        )}
      >
        {starter.action}
        <span
          aria-hidden
          className="inline-flex transition-transform duration-fast ease-out-custom group-hover/starter:translate-x-0.5 motion-reduce:transition-none"
        >
          <IconArrowRight className="size-icon-sm" />
        </span>
      </button>
    </li>
  );
}
