import * as texts from '../texts.js';
import { HIGH_PERCENT, pillText, statusLine } from '../ui/format.js';
import type { SessionView } from '../ui/status-source.js';
import type { Store, Target } from './store.js';

export const MEMORY_ICON = 'outline-brain';

/** `menu` draws the popover for the same session the pill shows. */
export function addPill(ctx: WindowContext, store: Store, menu: (view: View, target: Target) => UiNode | null): void {
  // The app leaves `directory` empty for a session on another server, so the store's target counts.
  const targetOf = (props: ComposerPillProps) => {
    const target = store.target();
    return target?.sessionID === props.sessionId ? target : undefined;
  };
  ctx.AddComposerPill({
    id: 'memory',
    show(props) {
      const target = targetOf(props);
      return target && pillView(store.view(target));
    },
    renderMenu(view, props) {
      const target = targetOf(props);
      return target && menu(view, target);
    },
  });
}

function pillView(view: SessionView | undefined): ComposerPillView | undefined {
  const line = statusLine(view, texts.DESKTOP_HINTS);
  if (line.kind === 'hidden') return undefined;
  let tone: Tone | undefined;
  if (line.kind === 'on') {
    if (view?.activity.at(-1)?.kind === 'failure') tone = 'danger';
    else if ((line.percent ?? 0) >= HIGH_PERCENT) tone = 'warning';
  }
  // `title` replaces the label for screen readers, so it carries both.
  const label = pillText(line);
  const title = line.kind === 'on' ? `${texts.MEMORY}: ${label}` : label;
  return { label, title, icon: MEMORY_ICON, ...(tone === undefined ? {} : { tone }) };
}
