import type { Context } from '@opencode/plugin/gui';
import { For, Show } from 'solid-js';
import type { Accessor } from 'solid-js';
import {
  DESKTOP_HINTS,
  MODEL_HINT,
  activityText,
  failureHint,
  modelText,
  phaseExplanation,
  recentActivity,
  relativeTime,
  statusSummary,
} from '../ui/format.js';
import type { SessionView } from '../ui/status-source.js';
import type { Actions } from './actions.js';
import { openObservations } from './observations.js';
import { SETTINGS_PAGE, isAppServer } from './status.js';
import type { SessionTarget, StatusStore } from './status.js';

const ACTIVITY_SHOWN = 5;

interface MemoryMenuProps {
  readonly ctx: Pick<Context, 'ui' | 'dialogs' | 'toast' | 'layout'>;
  readonly store: StatusStore;
  readonly actions: Actions;
  readonly target: SessionTarget;
  readonly view: Accessor<SessionView | undefined>;
  close(): void;
}

// The host's Button takes no aria-label, and its Tooltip describes only its own wrapper, so the
// full phrase is the button's accessible name as hidden text.
function Label(props: { short: string; full: string }) {
  return (
    <>
      <span aria-hidden="true">{props.short}</span>
      <span class="mastra-om-sr">{props.full}</span>
    </>
  );
}

export function MemoryMenu(props: MemoryMenuProps) {
  const ui = props.ctx.ui;
  const status = () => props.view()?.status;
  const managed = () => status()?.managed === true;
  const ready = () => props.view()?.availability === 'ready';
  const canAttach = () =>
    status()?.reason === 'backlog' && status()?.attach === undefined && !props.actions.attaching(props.target);
  const activity = () => recentActivity(props.view()?.activity ?? [], ACTIVITY_SHOWN);
  const lastError = () => status()?.lastError?.message;

  // Closes first, so a dialog the action opens is not hidden behind the popover; the target is
  // read before, since closing ends the render.
  const act = (run: (target: SessionTarget) => unknown) => () => {
    const target = props.target;
    props.close();
    void run(target);
  };

  return (
    <div class="mastra-om-menu">
      <div class="mastra-om-section">
        <h3 class="mastra-om-title">Memory</h3>
        <p class="mastra-om-summary">{statusSummary(props.view(), DESKTOP_HINTS)}</p>
        <Show when={phaseExplanation(props.view())}>{text => <p class="mastra-om-hint">{text()}</p>}</Show>
        <Show when={lastError()}>{message => <p class="mastra-om-error">{message()}</p>}</Show>
      </div>

      <Show when={status()}>
        {current => (
          <div class="mastra-om-section">
            <dl class="mastra-om-rows">
              <dt>Observer</dt>
              <dd class="mastra-om-model">{modelText(current().models.observer)}</dd>
              <dt>Reflector</dt>
              <dd class="mastra-om-model">{modelText(current().models.reflector)}</dd>
            </dl>
            <p class="mastra-om-hint">{MODEL_HINT}</p>
          </div>
        )}
      </Show>

      <Show when={activity().length > 0}>
        <div class="mastra-om-section">
          <h4 class="mastra-om-heading">Recent activity</h4>
          <ul class="mastra-om-activity">
            <For each={activity()}>
              {entry => (
                <li data-kind={entry.kind}>
                  <span class="mastra-om-age">{relativeTime(entry.at, Date.now())}</span>
                  <span class="mastra-om-body">
                    <span class="mastra-om-entry">{activityText(entry)}</span>
                    <Show when={entry.kind === 'failure'}>
                      <span class="mastra-om-hint">{failureHint(entry.role)}</span>
                    </Show>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>

      <div class="mastra-om-actions">
        <ui.Tooltip value="View observations">
          <ui.Button
            size="small"
            icon="eye"
            disabled={!ready()}
            onClick={act(target => openObservations(props.ctx, props.store, target))}
          >
            <Label short="View" full="View observations" />
          </ui.Button>
        </ui.Tooltip>
        <Show when={canAttach()}>
          <ui.Tooltip value="Attach memory to this session">
            <ui.Button size="small" icon="download" onClick={act(target => props.actions.attach(target))}>
              <Label short="Attach" full="Attach memory to this session" />
            </ui.Button>
          </ui.Tooltip>
        </Show>
        {/* The settings page reaches only this computer's server. */}
        <Show when={isAppServer(props.target.server)}>
          <ui.Tooltip value="Memory settings">
            <ui.Button size="small" icon="sliders" onClick={act(() => props.ctx.layout.settings(SETTINGS_PAGE))}>
              <Label short="Settings" full="Memory settings" />
            </ui.Button>
          </ui.Tooltip>
        </Show>
        {/* A session that can attach has no memory to clear; hiding it keeps the row on one line. */}
        <Show when={!canAttach()}>
          <ui.Tooltip value="Clear memory">
            <ui.Button
              size="small"
              variant="danger"
              icon="trash"
              disabled={!managed()}
              onClick={act(target => props.actions.clear(target))}
            >
              <Label short="Clear" full="Clear memory" />
            </ui.Button>
          </ui.Tooltip>
        </Show>
      </div>
    </div>
  );
}
