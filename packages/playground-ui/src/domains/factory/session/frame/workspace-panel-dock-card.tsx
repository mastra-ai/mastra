import { PanelStack } from '../panel-stack';
import {
  cardContentWidthClass,
  cardHeightClass,
  cardMotionClass,
  cardRadiusClass,
  cardRevealClass,
  cardTrackClass,
  panelRevealClass,
} from '../thread/workspace-viewer/layout';
import { useWorkspacePanel } from './use-workspace-panel';
import { WorkspaceFilesContent } from './workspace-files-content';
import { overlaySurfaceStyle, raisedSurfaceStyle } from '@/ds/primitives/raised-surface';
import { cn } from '@/lib/utils';

export function WorkspacePanelDockCard() {
  const { docked, hasDocked, cardSize: size, setCardSize } = useWorkspacePanel();

  return (
    <div
      inert={!docked}
      data-testid="workspace-files-card"
      className={cn(
        'absolute',
        '-top-[calc(var(--panel-reveal)*var(--dock-overhang))] -right-[calc(var(--panel-reveal)*var(--dock-overhang))]',
        cardRevealClass,
        cardTrackClass,
        panelRevealClass,
      )}
    >
      <PanelStack
        full={size === 'full' || size === 'expanded'}
        card={{
          'data-resized': size !== undefined || undefined,
          className: cn(
            '[transition-property:border-radius,box-shadow] [interpolate-size:allow-keywords]',
            // Without keyword interpolation the height would jump while the width glides.
            'motion-safe:supports-[interpolate-size:allow-keywords]:[transition-property:height,border-radius,box-shadow]',
            cardMotionClass,
            docked
              ? cn(
                  overlaySurfaceStyle,
                  size === 'expanded' ? 'rounded-none' : cardRadiusClass,
                  cardHeightClass[size ?? 'compact'],
                )
              : cn(raisedSurfaceStyle, 'h-(--capsule-height) rounded-[calc(var(--capsule-height)/2)]'),
          ),
        }}
        contentClassName={cn(
          cardContentWidthClass,
          'origin-top-right self-end',
          'transition-[opacity,filter,scale] ease-(--resize-ease) motion-reduce:transition-none',
          docked
            ? 'opacity-100 duration-0 [[data-panel-moved]_&]:delay-75 [[data-panel-moved]_&]:duration-(--duration-slow)'
            : 'opacity-0 duration-(--duration-fast) motion-safe:scale-[0.96] motion-safe:blur-xs',
        )}
      >
        {hasDocked && <WorkspaceFilesContent visible={docked} onSizeChange={setCardSize} />}
      </PanelStack>
    </div>
  );
}
