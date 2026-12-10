// The action groups are absent: CSS pins them to the box's bottom corners in both layouts.
const PARTS = '[data-slot="composer-box-content"] > :not([data-slot="composer-actions"])';
const DETAILS = '[data-slot="composer-actions-detail"] > *';
const LINE_HIDDEN = '[data-composer-line-hidden]';

interface Offset {
  x: number;
  y: number;
}

interface Presence {
  width: number;
  height: number;
  opacity: number;
  shown: boolean;
}

/** Where it stands in its row; read mid-glide, so a glide that reverses another picks up where that one was. */
interface Room {
  width: number;
  marginInlineEnd: number;
  opacity: number;
}

interface LineHidden extends Room {
  display: string;
}

interface Detail extends Room {
  position: string;
}

interface Layout {
  boxHeight: number;
  parts: Map<HTMLElement, Offset>;
  details: Map<HTMLElement, Detail>;
  lineHidden: Map<HTMLElement, LineHidden>;
}

/**
 * Parts are placed by where their content starts, so a padding change between the two layouts never
 * jumps, and from the box's bottom edge, which holds still while the box grows upward.
 */
function partOffset(box: DOMRect, part: HTMLElement): Offset {
  const content = part.querySelector('[data-slot="composer-input"]') ?? part;
  const rect = content.getBoundingClientRect();
  const style = getComputedStyle(content);
  return {
    x: rect.left - box.left + Number.parseFloat(style.paddingLeft),
    y: rect.top - box.bottom + Number.parseFloat(style.paddingTop),
  };
}

function presence(element: HTMLElement): Presence {
  const style = getComputedStyle(element);
  const { width, height } = element.getBoundingClientRect();
  return {
    width,
    height,
    opacity: Number(style.opacity),
    shown: style.visibility !== 'hidden',
  };
}

function readLayout(box: HTMLElement): Layout {
  const boxRect = box.getBoundingClientRect();
  const parts = new Map<HTMLElement, Offset>();
  for (const part of box.querySelectorAll<HTMLElement>(PARTS)) parts.set(part, partOffset(boxRect, part));

  const details = new Map<HTMLElement, Detail>();
  for (const detail of box.querySelectorAll<HTMLElement>(DETAILS)) {
    const style = getComputedStyle(detail);
    // Hidden, it's taken out of the row: it has no room there, whatever it measures.
    const inRow = style.position !== 'absolute' && style.visibility !== 'hidden';
    details.set(detail, {
      width: inRow ? detail.getBoundingClientRect().width : 0,
      marginInlineEnd: Number.parseFloat(style.marginInlineEnd) || 0,
      opacity: Number(style.opacity),
      position: style.position,
    });
  }

  const lineHidden = new Map<HTMLElement, LineHidden>();
  for (const element of box.querySelectorAll<HTMLElement>(LINE_HIDDEN)) {
    const style = getComputedStyle(element);
    lineHidden.set(element, {
      width: element.getBoundingClientRect().width,
      marginInlineEnd: Number.parseFloat(style.marginInlineEnd) || 0,
      opacity: Number(style.opacity),
      display: style.display,
    });
  }

  return { boxHeight: boxRect.height, parts, details, lineHidden };
}

function cssTimeInMs(value: string) {
  const time = value.trim();
  return Number.parseFloat(time) * (time.endsWith('ms') ? 1 : 1000);
}

const px = (value: number) => `${value}px`;
const moved = (from: Offset, to: Offset) => Math.abs(from.x - to.x) >= 0.5 || Math.abs(from.y - to.y) >= 0.5;

function glideTiming(element: HTMLElement) {
  const style = getComputedStyle(element);
  const timing: KeyframeAnimationOptions = {
    duration: cssTimeInMs(style.getPropertyValue('--duration-slow')),
    easing: style.getPropertyValue('--ease-in-out-custom').trim(),
  };
  return { timing, glides: !window.matchMedia('(prefers-reduced-motion: reduce)').matches };
}

const styleHolders = new WeakMap<HTMLElement, Animation>();

/** Drops a style held for a glide once it ends. Cancel fires a task later, so a newer glide's hold is left alone. */
function releaseWhenDone(element: HTMLElement, property: string, animation: Animation) {
  styleHolders.set(element, animation);
  const release = () => {
    if (styleHolders.get(element) === animation) element.style.removeProperty(property);
  };
  animation.addEventListener('finish', release);
  animation.addEventListener('cancel', release);
  // The promise settles before the `finish` event, so whoever awaits the glide measures without the hold.
  animation.finished?.then(release, release);
}

function animateStatus(
  status: HTMLElement,
  first: Presence,
  last: Presence,
  timing: KeyframeAnimationOptions,
  glides: boolean,
): Animation | undefined {
  if (first.opacity === last.opacity && first.height === last.height) return undefined;
  const keyframes: PropertyIndexedKeyframes = {
    opacity: [first.opacity, last.opacity],
    visibility: ['visible', 'visible'],
  };
  if (glides) {
    keyframes.height = [px(first.height), px(last.height)];
    keyframes.minHeight = ['0px', '0px'];
  }
  status.style.overflow = 'hidden';
  const animation = status.animate(keyframes, timing);
  releaseWhenDone(status, 'overflow', animation);
  return animation;
}

/**
 * Parts the one-line layout drops, and actions an idle line hides, grow in and shrink out in place, so
 * their neighbors slide along and nothing lands on them mid-glide. Leaving, the part stays laid out
 * (`held`, the style that kept it in the row) until the glide ends; a negative margin swallows its flex
 * gap, so neither end of the glide jumps by the gap.
 */
function glideInPlace(
  element: HTMLElement,
  from: Room,
  to: Room,
  held: { property: string; value: string },
  timing: KeyframeAnimationOptions,
  glides: boolean,
): Animation | undefined {
  const leaving = to.width < 0.5;
  if (leaving && !glides) return undefined;
  const keyframes: PropertyIndexedKeyframes = { opacity: [from.opacity, to.opacity] };
  if (glides) {
    let row = element.parentElement;
    while (row && getComputedStyle(row).display === 'contents') row = row.parentElement;
    const gap = row ? Number.parseFloat(getComputedStyle(row).columnGap) || 0 : 0;
    // A border or padding keeps a box from drawing narrower than them, so the margin gives that room back too.
    const style = getComputedStyle(element);
    const inset = ['borderInlineStartWidth', 'borderInlineEndWidth', 'paddingInlineStart', 'paddingInlineEnd'] as const;
    const floor = inset.reduce((sum, property) => sum + (Number.parseFloat(style[property]) || 0), 0);
    const margin = ({ width, marginInlineEnd }: Room) => px(width < 0.5 ? -gap - floor : marginInlineEnd);
    keyframes.width = [px(from.width), px(to.width)];
    keyframes.marginInlineEnd = [margin(from), margin({ ...to, marginInlineEnd: 0 })];
    keyframes.minWidth = ['0px', '0px'];
    keyframes.overflow = ['clip', 'clip'];
  }
  if (!leaving) return element.animate(keyframes, timing);

  keyframes.visibility = ['visible', 'visible'];
  element.style.setProperty(held.property, held.value);
  const animation = element.animate(keyframes, timing);
  releaseWhenDone(element, held.property, animation);
  return animation;
}

/** Applies a change to the status footer alone, such as it emptying, and glides its row open or shut. */
export function glideComposerStatus(
  status: HTMLElement,
  apply: () => void,
  running: readonly Animation[],
): Animation[] {
  if (typeof status.animate !== 'function') {
    apply();
    return [];
  }
  const first = presence(status);
  for (const animation of running) animation.cancel();
  apply();
  const { timing, glides } = glideTiming(status);
  const animation = animateStatus(status, first, presence(status), timing, glides);
  return animation ? [animation] : [];
}

/**
 * Applies a change between the one-line and open layouts, then glides every part from where it was
 * drawn. Reads positions mid-flight, so a change that interrupts a running glide starts from there.
 * Returns the running animations, to be cancelled by the next change.
 */
export function morphComposerLine(root: HTMLElement, apply: () => void, running: readonly Animation[]): Animation[] {
  const box = root.querySelector<HTMLElement>('[data-slot="composer-box"]');
  if (!box || typeof box.animate !== 'function') {
    apply();
    return [];
  }
  const first = readLayout(box);
  for (const animation of running) animation.cancel();
  apply();
  const last = readLayout(box);

  const { timing, glides } = glideTiming(root);
  const animations: Animation[] = [];

  if (glides && first.boxHeight !== last.boxHeight) {
    animations.push(box.animate({ height: [px(first.boxHeight), px(last.boxHeight)] }, timing));
  }

  for (const [detail, to] of last.details) {
    const from = first.details.get(detail);
    if (!from || from.opacity === to.opacity) continue;
    const held = { property: 'position', value: from.position };
    const glide = glideInPlace(detail, from, to, held, timing, glides);
    if (glide) animations.push(glide);
  }

  for (const [element, to] of last.lineHidden) {
    const from = first.lineHidden.get(element);
    if (!from || Math.abs(from.width - to.width) < 0.5) continue;
    // Laid out as `display: none`, it reads fully opaque.
    const shown = (room: Room) => ({ ...room, opacity: room.width < 0.5 ? 0 : room.opacity });
    const held = { property: 'display', value: from.display };
    const glide = glideInPlace(element, shown(from), shown(to), held, timing, glides);
    if (glide) animations.push(glide);
  }

  // Measured once the glides above have started: the width they grow or give back carries the parts the rest of the way.
  if (glides) {
    const boxRect = box.getBoundingClientRect();
    for (const [part, from] of first.parts) {
      if (!part.isConnected) continue;
      const to = partOffset(boxRect, part);
      if (!moved(from, to)) continue;
      animations.push(part.animate({ translate: [`${px(from.x - to.x)} ${px(from.y - to.y)}`, '0 0'] }, timing));
    }
  }

  return animations;
}
