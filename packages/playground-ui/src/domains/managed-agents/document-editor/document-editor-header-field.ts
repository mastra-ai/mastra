import { cn } from '@/lib/utils';

/**
 * A field that reads as the header text it edits: no padding, so the text sits where static text would, and an
 * outline offset outward, which takes no room, so hovering or focusing it moves nothing.
 */
export const headerFieldClassName = cn(
  'block w-full rounded-sm bg-transparent zoom-safe-text text-inherit placeholder:text-placeholder',
  'outline-1 outline-offset-2 outline-transparent outline-dashed hover:outline-border-strong focus:outline-border-focus',
  'aria-invalid:outline-destructive-foreground aria-invalid:focus:outline-destructive-foreground',
);
