import { Txt } from '../Txt';
import { Icon } from '@/ds/icons';
import { fieldsOnNested, raisedSurfaceStyle, surfaceStateLayerStyle } from '@/ds/primitives/raised-surface';
import { textStyle } from '@/ds/primitives/text';
import { cn } from '@/lib/utils';

export interface EntityProps {
  children: React.ReactNode;
  className?: string;
  onClick?: () => void;
  style?: React.CSSProperties;
}

export interface EntityRootProps extends EntityProps {
  /** `nested` for an entity inside a card or a section that already sits on one: the translucent fill of a box in
   * a card, pinned across hover. Defaults to `raised`, a card of its own. */
  surface?: 'raised' | 'nested';
  /** `center` centres the icon, the text and the trailing controls on one line (a row whose side parts are as tall as
   * the text). By default they stretch to the entity's height and the icon sits at the top. */
  align?: 'stretch' | 'center';
  /** Shows the hover layer without an `onClick`, for an entity whose own control (a stretched button or link) takes
   * the click. An entity with `onClick` always has it. */
  interactive?: boolean;
}

const entitySurfaces = {
  raised: raisedSurfaceStyle,
  nested: cn('bg-nested shadow-raised hover:bg-nested active:bg-nested', fieldsOnNested),
};

export const Entity = ({
  children,
  className,
  onClick,
  surface = 'raised',
  align = 'stretch',
  interactive = false,
}: EntityRootProps) => {
  return (
    <div
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={e => {
        if (!onClick) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick?.();
        }
      }}
      className={cn(
        entitySurfaces[surface],
        'group/entity flex gap-3 rounded-xl px-3 py-2',
        align === 'center' && 'items-center',
        // A state layer over the fill, never a swapped fill: the surface keeps its own across hover.
        (onClick || interactive) && surfaceStateLayerStyle,
        onClick && 'cursor-pointer',
        className,
      )}
      onClick={onClick}
    >
      {children}
    </div>
  );
};

export const EntityIcon = ({ children, className, style }: EntityProps) => {
  return (
    <Icon size="lg" className={cn('mt-1 shrink-0 text-muted-foreground', className)} style={style}>
      {children}
    </Icon>
  );
};

export interface EntityNameProps extends EntityProps {
  /** `subheading` for an entity in a dense list (one of many tools). Defaults to `heading`. */
  variant?: 'heading' | 'subheading';
  /** Keeps the name on one line and cuts it with an ellipsis, for a name the entity has no room to wrap. */
  truncate?: boolean;
}

export const EntityName = ({ children, className, variant = 'heading', truncate = false }: EntityNameProps) => {
  return (
    <Txt as="p" variant={variant} tone="ink" truncate={truncate} className={className}>
      {children}
    </Txt>
  );
};

export const EntityDescription = ({ children, className }: EntityProps) => {
  return <div className={cn(textStyle({ variant: 'caption', tone: 'muted' }), className)}>{children}</div>;
};

export const EntityContent = ({ children, className }: EntityProps) => {
  return <div className={cn('w-full flex-1', className)}>{children}</div>;
};
