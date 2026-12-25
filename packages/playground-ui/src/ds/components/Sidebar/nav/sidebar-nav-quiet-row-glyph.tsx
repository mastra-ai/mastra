import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';

/** A small ellipsis centred in the row icon's box, so a quiet row's label starts where the rows' labels do. */
export function QuietRowGlyph() {
  return (
    <span aria-hidden="true" className="flex size-icon-md shrink-0 items-center justify-center">
      <IconDotGrid1x3Horizontal className="!size-icon-xs" />
    </span>
  );
}
