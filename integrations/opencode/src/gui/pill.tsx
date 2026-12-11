import { ComposerPill } from '@opencode/plugin/gui';
import type { ComposerPillTone, ComposerPillView, Context, MountedSession } from '@opencode/plugin/gui';
import type { SessionView } from '../ui/view-state.js';
import type { Actions } from './actions.js';
import { HIGH_PERCENT, pillLine, pillText } from './format.js';
import { MemoryMenu } from './menu.js';
import type { SessionTarget, StatusStore } from './status.js';

// The composer pill: the memory counter above the routed session's composer, the same text as
// the TUI footer, with the memory menu as its popover. The host shows no pills in a subagent's
// session (`ComposerPill` in @opencode/plugin/gui registries.ts).

/** Where a mounted session's memory is asked about. */
function targetOf(session: Pick<MountedSession, 'server' | 'id' | 'directory'>): SessionTarget {
  return { server: session.server, sessionID: session.id, directory: session.directory };
}

/**
 * What the pill shows for a view, or undefined to show none. The icon turns to the warning tone
 * near capacity and to the danger tone while the newest activity is a failure.
 */
function pillView(view: SessionView | undefined): ComposerPillView | undefined {
  const line = pillLine(view);
  if (line.kind === 'hidden') return undefined;
  let tone: ComposerPillTone | undefined;
  if (line.kind === 'on') {
    if (view?.activity.at(-1)?.kind === 'failure') tone = 'danger';
    else if ((line.percent ?? 0) >= HIGH_PERCENT) tone = 'warning';
  }
  return {
    label: pillText(line),
    icon: 'outline-brain',
    title: 'Memory',
    ...(tone === undefined ? {} : { tone }),
  };
}

/** Adds the composer pill. */
export function addPill(ctx: Context, store: StatusStore, actions: Actions): void {
  /**
   * The routed session's target. Only its composer shows a pill, so only its status is read
   * here; the menu reads the same entry of the store.
   */
  const routed = () => {
    const session = ctx.sessions.current();
    return session === undefined ? undefined : targetOf(session);
  };
  const view = store.use(routed);

  ctx.add(ComposerPill, {
    id: 'memory',
    /** The pill above `input.session`'s composer, or none when that is not the routed session. */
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
    /** The popover's content: the memory menu of the pill's session, reading its own view. */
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
