import { useId } from 'react';
import { PanelRow } from '../panel-parts';
import type { PanelModelPacks } from './types';
import { Badge } from '@/ds/components/Badge';
import { Button } from '@/ds/components/Button';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/ds/components/Select';
import { Skeleton } from '@/ds/components/Skeleton';
import { Txt } from '@/ds/components/Txt';
import { IconArrowRotateCounterClockwise } from '@/ds/icons/central/IconArrowRotateCounterClockwise';
import type { LinkComponent } from '@/ds/types/link-component';

/** Holds a colon, which no pack id does, so the option never stands for a pack. */
const DEFAULT_PACK = ':default';

/**
 * The model pack a phase's runs use: the default one, or another of the packs the project's work-item runs share.
 */
export function PhaseModelPack({
  phaseName,
  modelPackId,
  modelPacks,
  modelPacksHref,
  disabled,
  LinkComponent,
  onChange,
}: {
  phaseName: string;
  /** Unset on the default pack. */
  modelPackId: string | undefined;
  modelPacks: PanelModelPacks;
  /** Where the project's packs are made; unset on a host that has no such page. */
  modelPacksHref: string | undefined;
  disabled: boolean;
  LinkComponent: LinkComponent;
  /** Undefined puts the phase back on the default pack. */
  onChange: (modelPackId: string | undefined) => void;
}) {
  const notFoundId = useId();

  if (modelPacks.status === 'loading') {
    return (
      <PanelRow label="Model pack">
        <Skeleton className="h-5 w-24 motion-reduce:before:animate-none" />
      </PanelRow>
    );
  }

  if (modelPacks.status === 'error') {
    return (
      <PanelRow label="Model pack">
        <div role="alert" className="flex min-w-0 items-center gap-1">
          <Txt as="span" variant="caption" className="text-destructive-foreground">
            Couldn&apos;t load
          </Txt>
          <Button variant="ghost" size="icon-sm" aria-label="Retry" tooltip="Retry" onClick={modelPacks.onRetry}>
            <IconArrowRotateCounterClockwise aria-hidden />
          </Button>
        </div>
      </PanelRow>
    );
  }

  const { packs, defaultPackId } = modelPacks;
  if (packs.length === 0 && modelPackId === undefined) {
    return (
      <PanelRow label="Model pack">
        <div className="flex min-w-0 items-center gap-1">
          <Txt as="span" variant="caption" tone="muted">
            No shared packs
          </Txt>
          {modelPacksHref && (
            <Button size="sm" variant="ghost" render={<LinkComponent href={modelPacksHref} />}>
              Model settings
            </Button>
          )}
        </div>
      </PanelRow>
    );
  }

  const defaultPack = packs.find(pack => pack.id === defaultPackId);
  const missing = modelPackId !== undefined && !packs.some(pack => pack.id === modelPackId);
  const options = [
    { value: DEFAULT_PACK, label: defaultPack ? `Default (${defaultPack.name})` : 'Default' },
    // The default pack is offered on its own too: a phase on it keeps it when the default changes.
    ...packs.map(pack => ({ value: pack.id, label: pack.name })),
    // A pack out of the list stays picked, so the picker shows what the phase points at.
    ...(missing ? [{ value: modelPackId, label: modelPackId }] : []),
  ];
  const picked = modelPackId ?? DEFAULT_PACK;

  return (
    <PanelRow label="Model pack">
      {/* Takes the row's free width, so a long name truncates and the label keeps its own. */}
      <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
        {missing && (
          <Badge id={notFoundId} variant="destructive" size="sm">
            Not found
          </Badge>
        )}
        <Select
          value={picked}
          disabled={disabled}
          onValueChange={value => {
            // The select repeats its value as its items change under it: only a different pick is a change.
            const next = options.find(option => option.value === value);
            if (!next || next.value === picked) return;
            onChange(next.value === DEFAULT_PACK ? undefined : next.value);
          }}
        >
          <SelectTrigger
            size="sm"
            variant="ghost"
            aria-label={`${phaseName} model pack`}
            aria-describedby={missing ? notFoundId : undefined}
            className="w-auto min-w-0"
          >
            {/* Takes the trigger's shrinking, so the chevron keeps its size. */}
            <span className="min-w-0 flex-1">{options.find(option => option.value === picked)?.label}</span>
          </SelectTrigger>
          <SelectContent align="end">
            {options.map(option => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </PanelRow>
  );
}
