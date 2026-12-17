import { focusRing } from './transitions';
import { cn } from '@/lib/utils';

/**
 * A word or phrase with more behind it (a HoverCard, a Tooltip): a dotted underline that firms up on hover or focus,
 * the same cue as a metrics column header. It keeps the ink of the text around it.
 */
export const termClassName = cn(
  'cursor-help rounded-xs underline decoration-placeholder/45 decoration-dotted underline-offset-4',
  'transition-[text-decoration-color] duration-150 hover:decoration-placeholder focus-visible:decoration-placeholder',
  focusRing,
);
