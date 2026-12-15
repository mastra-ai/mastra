import type { CSSProperties } from 'react';
import type { Colors } from '@/ds/tokens/colors';
import './gradient-fill.css';

const statusTones = ['warning', 'destructive', 'info', 'success'] as const;

export type GradientFillTone = (typeof statusTones)[number] | keyof typeof Colors;

function isStatusTone(tone: GradientFillTone): tone is (typeof statusTones)[number] {
  return statusTones.some(status => status === tone);
}

export interface GradientFillSize {
  width: number;
  height: number;
}

export interface GradientFillProps extends GradientFillSize {
  tone: GradientFillTone;
  className?: string;
}

interface GradientFillStyle extends CSSProperties {
  '--gradient-width': string;
  '--gradient-height': string;
  '--gradient-ink'?: string;
}

/**
 * A static, decorative gradient. CSS owns the theme. It fills its nearest
 * positioned ancestor: give the parent `relative` and a size.
 */
export function GradientFill({ tone, width, height, className }: GradientFillProps) {
  const statusTone = isStatusTone(tone);
  const style: GradientFillStyle = {
    '--gradient-width': `${width}px`,
    '--gradient-height': `${height}px`,
  };
  if (!statusTone) {
    // Fixed brand colors use Tailwind's namespace; semantic roles use raw variables.
    const property = tone.startsWith('brand-') ? `--color-${tone}` : `--${tone}`;
    style['--gradient-ink'] = `var(${property})`;
  }

  return <span aria-hidden data-gradient-tone={statusTone ? tone : 'color'} className={className} style={style} />;
}
