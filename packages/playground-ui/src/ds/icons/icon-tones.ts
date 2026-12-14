import { textTones } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

// An icon takes the ink of the text it sits with, plus the hues that tell kinds apart (a folder, a script, a
// storage provider), the same hues as Badge.
export const iconTones = {
  ...textTones,
  amber: 'text-badge-amber-indicator',
  blue: 'text-badge-blue-indicator',
  cyan: 'text-badge-cyan-indicator',
  green: 'text-badge-green-indicator',
  orange: 'text-badge-orange-indicator',
  pink: 'text-badge-pink-indicator',
  purple: 'text-badge-purple-indicator',
  red: 'text-badge-red-indicator',
  /** An icon color's hue, read from `--icon-hue` on the icon or an ancestor (`iconPaint`). */
  hue: 'text-icon-hue',
};

export type IconTone = keyof typeof iconTones;

export interface IconToneProps {
  /** Ink of the icon. Omitted, it takes the color of the text around it. */
  tone?: IconTone;
}

/**
 * What a hand-drawn `<svg>` icon puts on itself for a `tone`: the ink, and the `data-tone` marker that keeps a
 * control's icon ink (`controlIconState`) off it.
 */
export function iconToneProps(tone: IconTone | undefined, className: string | undefined) {
  return { 'data-tone': tone, className: cn(tone && iconTones[tone], className) || undefined };
}
