import { useId } from 'react';
import type { ReactNode } from 'react';
import { ModelPackTimeline } from './model-pack-timeline';
import type { ModelPack } from './model-packs';
import { Badge } from '@/ds/components/Badge';
import { Txt } from '@/ds/components/Txt';
import { IconCheckmark2Medium } from '@/ds/icons/central/IconCheckmark2Medium';

import { cn } from '@/utils/cn';

interface ModelPackSectionProps<Pack extends ModelPack> {
  packs: readonly Pack[];
  selectedPackId: string | undefined;
  defaultPackId: string | undefined;
  disabled: boolean;
  onPick: (pack: Pack) => void;
  renderProviderIcon: (provider: string) => ReactNode;
  /** A caption under the heading, for what holds for every pack on this host. */
  note?: string;
}

const DEFAULT_BADGE = 'Default';

/** The packs atop a model picker, each with its models in fallback order; picking one routes on it. */
export function ModelPackSection<Pack extends ModelPack>({
  packs,
  selectedPackId,
  defaultPackId,
  disabled,
  onPick,
  renderProviderIcon,
  note,
}: ModelPackSectionProps<Pack>) {
  const noteId = useId();
  if (!packs.length) return null;
  return (
    <section aria-label="Packs" aria-describedby={note ? noteId : undefined} className="flex flex-col gap-1 p-1.5">
      <Txt as="h3" variant="caption" tone="muted" className="px-2">
        Packs
      </Txt>
      {note ? (
        <Txt id={noteId} variant="caption" tone="muted" className="px-2">
          {note}
        </Txt>
      ) : null}
      <ul className="flex max-h-48 flex-col overflow-y-auto overscroll-contain">
        {packs.map(pack => {
          const active = pack.id === selectedPackId;
          const badged = pack.id === defaultPackId && pack.name !== DEFAULT_BADGE;
          return (
            <li
              key={pack.id}
              className={cn(
                'relative flex flex-col gap-0.5 rounded-lg px-2 py-1.5 text-muted-foreground',
                'hover:bg-fill hover:text-foreground has-focus-visible:bg-fill has-focus-visible:text-foreground',
                'has-disabled:pointer-events-none has-disabled:opacity-50',
                active && 'text-foreground',
              )}
            >
              <button
                type="button"
                aria-pressed={active}
                aria-label={pack.name}
                disabled={disabled}
                onClick={() => onPick(pack)}
                className="flex w-full items-center gap-2.5 text-left text-body-sm outline-none after:absolute after:inset-0 after:rounded-lg"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{pack.name}</span>
                  {badged ? (
                    <Badge variant="blue" size="xs">
                      {DEFAULT_BADGE}
                    </Badge>
                  ) : null}
                </span>
                {active ? <IconCheckmark2Medium aria-hidden className="ml-auto shrink-0" /> : null}
              </button>
              <div className="pointer-events-none">
                <ModelPackTimeline entries={pack.models} renderProviderIcon={renderProviderIcon} />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
