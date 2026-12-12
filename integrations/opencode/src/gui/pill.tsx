import { ComposerPill } from '@opencode/plugin/gui';
import type { ComposerPillTone, ComposerPillView, Context, MountedSession } from '@opencode/plugin/gui';
import { DESKTOP_HINTS, MEMORY } from '../texts.js';
import { HIGH_PERCENT, pillText, statusLine } from '../ui/format.js';
import type { SessionView } from '../ui/status-source.js';
import type { Actions } from './actions.js';
import { MemoryMenu } from './menu.js';
import type { SessionTarget, StatusStore } from './status.js';

function targetOf(session: Pick<MountedSession, 'server' | 'id' | 'directory'>): SessionTarget {
  return { server: session.server, sessionID: session.id, directory: session.directory };
}

function pillView(view: SessionView | undefined): ComposerPillView | undefined {
  const line = statusLine(view, DESKTOP_HINTS);
  if (line.kind === 'hidden') return undefined;
  let tone: ComposerPillTone | undefined;
  if (line.kind === 'on') {
    if (view?.activity.at(-1)?.kind === 'failure') tone = 'danger';
    else if ((line.percent ?? 0) >= HIGH_PERCENT) tone = 'warning';
  }
  return {
    label: pillText(line),
    icon: 'outline-brain',
    title: MEMORY,
    ...(tone === undefined ? {} : { tone }),
  };
}

export function addPill(ctx: Context, store: StatusStore, actions: Actions): void {
  // Only the routed session's composer shows the pill.
  const routed = () => {
    const session = ctx.sessions.current();
    return session === undefined ? undefined : targetOf(session);
  };
  const view = store.use(routed);

  ctx.add(ComposerPill, {
    id: 'memory',
    show(input) {
      try {
        const current = routed();
        if (current === undefined || current.sessionID !== input.session.id) return undefined;
        if (current.server.id !== input.session.server.id) return undefined;
        return pillView(view());
      } catch (error) {
        // A throw here would reach the host's composer row.
        console.error('[mastra-om] desktop pill failed', error);
        return undefined;
      }
    },
    menu(input) {
      const target = () => targetOf(input.session);
      const menuView = store.use(target);
      return (
        <MemoryMenu
          ctx={ctx}
          store={store}
          actions={actions}
          target={target()}
          view={menuView}
          close={() => input.close()}
        />
      );
    },
  });
}
