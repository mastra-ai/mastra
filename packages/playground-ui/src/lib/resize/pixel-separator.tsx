import { useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import { SeparatorGrip } from './separator-grip';
import { cn } from '@/lib/utils';

const KEYBOARD_STEP = 16;

export type PixelSeparatorProps = {
  /** The id of the element after the separator, which it resizes. */
  controls: string;
  /** Names what the separator resizes, e.g. "Resize span details". */
  label: string;
  /** The width of the element it resizes, in pixels. */
  width: number;
  min: number;
  /**
   * The room the separator leaves the elements before it in its container: the width never grows past the
   * rest. Read from the container when the reader reaches for the separator, so nothing is measured until then.
   */
  reserve?: number;
  /** Follows a drag, for every pointer move. */
  onResize: (width: number) => void;
  /** The width a drag ended on, or a key set: the one to remember. */
  onResizeEnd: (width: number) => void;
  variant?: 'line' | 'pill';
  className?: string;
};

type Drag = { pointerId: number; startX: number; startWidth: number; width: number; max?: number };

/**
 * A vertical separator that sets the width, in pixels, of the element after it: dragging it left widens that
 * element, and so do the arrow keys (Home and End jump to the bounds). Unlike `PanelSeparator`, it needs no
 * panel group: the host owns the width and lays the element out with it. While dragged it is
 * `data-separator="active"`, and a `peer/separator`, so the element can pause its width transition meanwhile.
 */
export function PixelSeparator({
  controls,
  label,
  width,
  min,
  reserve = 0,
  onResize,
  onResizeEnd,
  variant = 'line',
  className,
}: PixelSeparatorProps) {
  const drag = useRef<Drag | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  // The widest the element may be, as last measured; unknown where nothing lays out (no upper bound then).
  const [max, setMax] = useState<number>();
  const clamp = (next: number, bound = max) => Math.round(Math.max(min, Math.min(next, bound ?? Infinity)));
  const shownWidth = clamp(width);

  const measureMax = (separator: HTMLElement) => {
    const room = separator.parentElement?.clientWidth;
    const next = room ? Math.max(min, room - reserve) : undefined;
    setMax(next);
    return next;
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    drag.current = undefined;
    setDragging(false);
    if (current.width !== current.startWidth) onResizeEnd(current.width);
  };

  // Toward the element after the separator (right) narrows it; away from it widens it.
  const keyWidth = (key: string, bound: number | undefined) => {
    if (key === 'ArrowLeft') return width + KEYBOARD_STEP;
    if (key === 'ArrowRight') return width - KEYBOARD_STEP;
    if (key === 'Home') return min;
    if (key === 'End') return bound;
    return undefined;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const bound = measureMax(event.currentTarget);
    const next = keyWidth(event.key, bound);
    if (next === undefined) return;
    event.preventDefault();
    onResizeEnd(clamp(next, bound));
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-controls={controls}
      aria-label={label}
      aria-valuenow={shownWidth}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-separator={dragging ? 'active' : 'inactive'}
      className={cn(
        'group/separator peer/separator relative z-10 w-0 shrink-0 bg-transparent',
        'focus:outline-hidden focus-visible:outline-hidden',
        className,
      )}
      onFocus={event => measureMax(event.currentTarget)}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // The pointer may have ended before capture.
        }
        const bound = measureMax(event.currentTarget);
        const startWidth = clamp(width, bound);
        drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth, width: startWidth, max: bound };
        setDragging(true);
      }}
      onPointerMove={event => {
        const current = drag.current;
        if (!current || event.pointerId !== current.pointerId) return;
        current.width = clamp(current.startWidth + current.startX - event.clientX, current.max);
        onResize(current.width);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onKeyDown={onKeyDown}
    >
      <SeparatorGrip variant={variant} />
    </div>
  );
}
