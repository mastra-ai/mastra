import { useContext, useState } from 'react';
import type { CSSProperties } from 'react';

import { Txt } from '../Txt/Txt';
import { AvatarSizeContext, avatarInitialVariants, avatarSizeClasses } from './avatar-size';
import type { AvatarSize } from './avatar-size';
import { controlStateColorTransition } from '@/ds/primitives/transitions';
import type { CategoricalHue } from '@/lib/colors';
import { cn } from '@/lib/utils';

export type AvatarProps = {
  src?: string;
  name: string;
  size?: AvatarSize;
  interactive?: boolean;
  /** Tints the initial's circle with a palette hue and drops the border, e.g. one color per agent. */
  hue?: CategoricalHue;
};

// A small face carries its hue in a stronger fill and a lighter letter; from `md` up that reads loud, so larger faces
// take a soft tint. Light mode keeps the letter on the badge's darker ramp step for contrast.
const strongTint =
  'bg-[color-mix(in_oklab,var(--avatar-hue)_24%,transparent)] [--avatar-hue-ink:var(--avatar-hue-badge)] dark:[--avatar-hue-ink:var(--avatar-hue-light)]';
const softTint =
  'bg-[color-mix(in_oklab,var(--avatar-hue)_10%,transparent)] [--avatar-hue-ink:var(--avatar-hue-badge)] dark:[--avatar-hue-ink:var(--avatar-hue-mid)]';

const hueTintClasses: Record<AvatarSize, string> = {
  xs: strongTint,
  inline: strongTint,
  sm: strongTint,
  control: strongTint,
  md: softTint,
  lg: softTint,
  xl: softTint,
};

const hueStyle = (hue: CategoricalHue) =>
  ({
    '--avatar-hue': `var(--${hue}-500)`,
    '--avatar-hue-mid': `var(--${hue}-400)`,
    '--avatar-hue-light': `var(--${hue}-300)`,
    '--avatar-hue-badge': `var(--badge-${hue}-foreground)`,
  }) as CSSProperties;

export function AvatarNamed({ src, name, size, interactive = false, hue }: AvatarProps) {
  const contextSize = useContext(AvatarSizeContext);
  const [failedSrc, setFailedSrc] = useState<string>();
  const resolvedSize = size ?? contextSize ?? 'sm';
  const initial = name.trim()[0]?.toUpperCase() ?? 'A';
  const showImage = Boolean(src) && failedSrc !== src;
  const tint = showImage ? undefined : hue;

  return (
    <div
      data-slot="avatar"
      data-size={resolvedSize}
      className={cn(
        avatarSizeClasses[resolvedSize],
        'flex shrink-0 items-center justify-center overflow-hidden rounded-full',
        tint ? hueTintClasses[resolvedSize] : 'border border-border bg-fill',
        controlStateColorTransition,
        interactive && 'cursor-pointer',
        interactive && !tint && 'hover:border-border-hover',
      )}
      style={tint ? hueStyle(tint) : undefined}
    >
      {showImage ? (
        <img src={src} alt={name} className="size-full object-cover" onError={() => setFailedSrc(src)} />
      ) : (
        <Txt
          as="span"
          variant={avatarInitialVariants[resolvedSize]}
          tone={tint ? undefined : 'muted'}
          className={cn(
            'leading-none',
            tint && 'text-[color-mix(in_oklab,var(--avatar-hue-ink)_50%,var(--muted-foreground))]',
          )}
        >
          {initial}
        </Txt>
      )}
    </div>
  );
}
