import { transitions } from '@/ds/primitives/transitions';
import { cn } from '@/lib/utils';

/**
 * The blue line that marks where a rule will go, the same for a rule being added and one being moved. Its
 * `-translate-y-1/2` centers it on the hairline between two rows.
 */
export const insertionLineClass = cn(
  'pointer-events-none absolute inset-x-0 top-0 h-1 -translate-y-1/2 rounded-full bg-info-indicator opacity-0',
  transitions.opacity,
  'duration-fast motion-reduce:transition-none',
);
