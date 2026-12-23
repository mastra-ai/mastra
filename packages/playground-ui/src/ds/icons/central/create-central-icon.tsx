import { forwardRef, memo, useId } from 'react';
import type { ReactNode, SVGProps } from 'react';

import { iconTones } from '../icon-tones';
import type { IconTone } from '../icon-tones';
import { cn } from '@/lib/utils';

export type CentralIconProps = SVGProps<SVGSVGElement> & {
  size?: number | string;
  /** Ink of the icon. Omitted, it takes the color of the text around it. */
  tone?: IconTone;
  /** Turns the icon while something runs: a loading circle, a refresh arrow. Still when motion is reduced. */
  spin?: boolean;
  /** Fills the outline in solid ink, for a state that is on: a favourite star, a pinned pin. */
  filled?: boolean;
};

export const createCentralIcon = (name: string, renderShapes: (maskId: string) => ReactNode, opticalInset = 0) => {
  const viewBox = `${-opticalInset} ${-opticalInset} ${24 + 2 * opticalInset} ${24 + 2 * opticalInset}`;

  const CentralIcon = forwardRef<SVGSVGElement, CentralIconProps>(
    ({ size = 24, tone, spin, filled, className, ...props }, ref) => {
      const maskId = `central-${name}-${useId()}`;
      const labelled = props['aria-label'] !== undefined || props['aria-labelledby'] !== undefined;

      return (
        <svg
          ref={ref}
          width={size}
          height={size}
          viewBox={viewBox}
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
          aria-hidden={labelled ? undefined : true}
          data-central-icon={name}
          // A control (Button, menu row) inks the icons inside it; a toned icon keeps its own ink (`controlIconState`).
          data-tone={tone}
          className={cn(tone && iconTones[tone], spin && 'motion-safe:animate-spin', className) || undefined}
          {...props}
        >
          <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
            <rect width="24" height="24" fill="#000" />
            {/* The shapes draw into the mask in white, so a fill shows as ink: a CSS `fill` on the icon never reaches them. */}
            <g fill={filled ? '#fff' : 'none'} style={{ color: '#fff' }}>
              {renderShapes(`${maskId}-shape`)}
            </g>
          </mask>
          <rect width="24" height="24" fill="currentColor" mask={`url(#${maskId})`} />
        </svg>
      );
    },
  );

  CentralIcon.displayName = name;

  return memo(CentralIcon);
};
