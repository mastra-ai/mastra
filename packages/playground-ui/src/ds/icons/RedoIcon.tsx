import type { CentralIconProps } from './central/create-central-icon';
import { IconArrowUndoUp } from './central/IconArrowUndoUp';
import { cn } from '@/lib/utils';

/** Redo: the Central undo arrow turned to face forward, since the installed set has no redo glyph of its own. */
export const RedoIcon = ({ className, ...props }: CentralIconProps) => (
  <IconArrowUndoUp className={cn('-scale-x-100', className)} {...props} />
);
