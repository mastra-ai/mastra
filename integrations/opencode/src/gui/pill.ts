import * as texts from '../texts.js';
import { HIGH_PERCENT, pillText, statusLine } from '../ui/format.js';
import type { SessionView } from '../ui/status-source.js';
import type { Actions } from './actions.js';
import { MEMORY_ICON } from './look.js';
import { memoryMenu } from './menu.js';
import type { Store } from './store.js';

export function addPill(ctx: WindowContext, store: Store, actions: Actions): void {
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
      return target && memoryMenu(ctx, store, actions, view, target);
    },
  });
}

function pillView(view: SessionView | undefined): ComposerPillView | undefined {
  const line = statusLine(view, texts.DESKTOP_HINTS);
  if (line.kind === 'hidden') return undefined;
  const label = pillText(line);
  const pill = { label, icon: MEMORY_ICON };
  if (line.kind === 'off') return pill;
  let tone: Tone | undefined;
  if (view?.activity.at(-1)?.kind === 'failure') tone = 'danger';
  else if ((line.percent ?? 0) >= HIGH_PERCENT) tone = 'warning';
  // `title` replaces the label for screen readers, which do not see the icon.
  const detail = label.replace(texts.MEMORY_LABEL, '').trim();
  const title = detail === '' ? texts.MEMORY : `${texts.MEMORY}: ${detail}`;
  return { ...pill, title, ...(tone === undefined ? {} : { tone }) };
}
