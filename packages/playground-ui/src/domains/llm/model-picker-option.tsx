import type { ModelPickerEntry } from './model-picker-labs';
import { modelPath } from './model-picker-labs';
import { ProviderLogo } from './provider-logo';
import { Badge } from '@/ds/components/Badge';
import { CommandItem } from '@/ds/components/Command';
import { Txt } from '@/ds/components/Txt';
import { formatModelName } from '@/utils/model';

interface ModelPickerOptionProps {
  providerId: string;
  entry: ModelPickerEntry;
  /** The picked model. Unmarked to the eye (the trigger names it), but announced as current. */
  selected: boolean;
  isDefault: boolean;
  onSelect: () => void;
  /** The phone sheet's rows are touch-sized, so their logos grow with them. */
  sheet: boolean;
}

/** A model: its lab's logo and its name, then its id, muted, where the picker is wide enough for it. */
export function ModelPickerOption({ providerId, entry, selected, isDefault, onSelect, sheet }: ModelPickerOptionProps) {
  const path = modelPath(providerId, entry.model.id);
  return (
    <CommandItem
      value={`${providerId}/${entry.model.id}`}
      title={path}
      aria-current={selected || undefined}
      onSelect={onSelect}
    >
      <span aria-hidden className="flex shrink-0">
        <ProviderLogo providerId={entry.lab} size={sheet ? 18 : 14} />
      </span>
      <span className="truncate">{formatModelName(entry.model.id)}</span>
      {isDefault ? (
        <Badge variant="blue" size="xs">
          Default
        </Badge>
      ) : null}
      {/* The row's title carries it for assistive tech, so its name stays the model's. */}
      <Txt
        as="span"
        aria-hidden
        variant="caption"
        tone="muted"
        truncate
        className="ml-auto hidden min-w-0 @min-[26rem]/model-picker:block"
      >
        {path}
      </Txt>
    </CommandItem>
  );
}
