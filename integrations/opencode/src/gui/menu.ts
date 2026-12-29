import type { RpcActivity } from '../rpc.js';
import * as texts from '../texts.js';
import {
  activityText,
  modelText,
  phaseExplanation,
  recentActivity,
  relativeTime,
  statusSummary,
} from '../ui/format.js';
import type { Actions } from './actions.js';
import { ui } from './host.js';
import * as look from './look.js';
import { SETTINGS_PAGE } from './settings.js';
import { LOCAL_SERVER } from './store.js';
import type { Store, Target } from './store.js';

const ACTIVITY_SHOWN = 5;

// The app's popover is 320 points wide with a 4.5-point inset (plugin_host/ui/overlays.rs), so
// the text is a size smaller than elsewhere and a line fits about this many characters.
const LONGEST_WORD = 28;
const SMALL = { size: 12, lineHeight: 16 } as const;
const BODY = { ...look.BODY, ...SMALL } as const;
const MUTED = { ...look.MUTED, ...SMALL } as const;
const HINT = { ...MUTED, color: 'text-faint' } as const;
const ERROR = { ...look.ERROR, ...SMALL } as const;

export function memoryMenu(
  ctx: WindowContext,
  store: Store,
  actions: Actions,
  view: View,
  target: Target,
): UiNode | null {
  const version = `${store.changed.Version()}:${view.dark}:${look.minute()}`;
  return view.Memo(`memory-menu-${target.server}-${target.sessionID}`, version, () =>
    draw(ctx.services, store, actions, target),
  );
}

function draw({ Popover, Layout }: WindowServices, store: Store, actions: Actions, target: Target): UiNode {
  const session = store.view(target);
  const status = session?.status;
  const explanation = phaseExplanation(session);
  const activity = recentActivity(session?.activity ?? [], ACTIVITY_SHOWN);
  // A failed step records its error in both places; the activity says more.
  const newest = activity[0];
  const error = status?.lastError?.message;
  const repeated = error !== undefined && newest?.kind === 'failure' && newest.text.endsWith(error);
  const canAttach =
    (status?.reason === 'backlog' || status?.reason === 'detached') &&
    status.attach === undefined &&
    !actions.attaching(target);

  // Closes first, so a dialog the action opens does not sit under the popover.
  const button = (key: keyof typeof texts.MENU_ACTIONS, icon: IconName, run: () => unknown, props?: UiButtonProps) =>
    ui.button({
      key: `memory-${key}`,
      text: texts.MENU_ACTIONS[key],
      icon,
      size: 'small',
      onPress: () => {
        Popover.Close();
        void run();
      },
      ...props,
    });

  return ui.col({ key: 'memory-menu', w: 'full', gap: 12, pad: 8 }, [
    ui.col(
      {
        key: 'memory-details',
        w: 'full',
        gap: 12,
        maxH: 400,
        scrollY: true,
        role: 'region',
        label: texts.MEMORY,
        focusable: true,
      },
      [
        ui.col({ key: 'summary', w: 'full', gap: 4 }, [
          ui.text(texts.MEMORY, look.TITLE),
          ui.text(statusSummary(session, texts.DESKTOP_HINTS), { ...MUTED, tabular: true }),
          explanation !== undefined && ui.text(explanation, HINT),
          error !== undefined && !repeated && look.copyable(error, LONGEST_WORD, ERROR),
        ]),
        status?.models !== undefined &&
          ui.col({ key: 'models', w: 'full', gap: 4 }, [
            modelRow(texts.ROLE_TITLES.observer, status.models.observer),
            modelRow(texts.ROLE_TITLES.reflector, status.models.reflector),
            ui.text(texts.MODEL_HINT, HINT),
          ]),
        activity.length > 0 &&
          ui.col({ key: 'activity', w: 'full', gap: 4 }, [
            ui.text(texts.RECENT_ACTIVITY, { ...MUTED, weight: 'medium' }),
            ...activity.map(activityRow),
          ]),
      ],
    ),
    ui.divider({ key: 'memory-rule' }),
    ui.row({ key: 'memory-actions', w: 'full', gap: 6, wrap: true }, [
      button('view', 'eye', () => actions.view(target), { disabled: session?.availability !== 'ready' }),
      canAttach && button('attach', 'download', () => actions.attach(target)),
      // The settings page reaches only this computer's server.
      target.server === LOCAL_SERVER && button('settings', 'sliders', () => Layout.OpenSettings(SETTINGS_PAGE)),
      // A session that can attach has no memory to clear; hiding it keeps the row on one line.
      !canAttach &&
        button('clear', 'trash', () => actions.clear(target), {
          variant: 'danger',
          disabled: status?.managed !== true && status?.reason !== 'error',
        }),
    ]),
  ]);
}

/** A name too long for the row ends in an ellipsis, and its tooltip has all of it. */
function modelRow(role: string, model: string): UiNode {
  const name = modelText(model);
  return ui.row({ key: `model-${role}`, w: 'full', gap: 12, align: 'center' }, [
    ui.text(role, { ...SMALL, color: 'text-muted', noWrap: true }),
    ui.text(name, {
      ...SMALL,
      color: 'text-chrome',
      mono: true,
      truncate: true,
      grow: 1,
      shrink: true,
      minW: 0,
      textAlign: 'end',
      help: name,
    }),
  ]);
}

function activityRow(entry: RpcActivity, index: number): UiNode {
  const failed = entry.kind === 'failure';
  const text = activityText(entry);
  return ui.row({ key: `activity-${index}`, w: 'full', gap: 8, align: 'start' }, [
    ui.text(relativeTime(entry.at, Date.now()), { ...SMALL, color: 'text-faint', tabular: true, noWrap: true, w: 28 }),
    ui.col({ grow: 1, shrink: true, minW: 0 }, [
      failed ? look.copyable(text, LONGEST_WORD, ERROR) : ui.text(look.breakable(text, LONGEST_WORD), BODY),
      failed && ui.text(texts.failureHint(entry.role), HINT),
    ]),
  ]);
}
