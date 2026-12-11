import type { Context } from '@opencode/plugin/gui';
import { For, Show } from 'solid-js';
import type { Accessor } from 'solid-js';
import { SETTINGS_PAGE, isAppServer } from '../host/gui-host.js';
import {
  MODEL_HINT,
  THRESHOLDS,
  activityText,
  failureHint,
  modelText,
  recentActivity,
  relativeTime,
} from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';
import type { Actions } from './actions.js';
import { statusSummary, thresholdUsage } from './format.js';
import { openObservations } from './observations.js';
import type { SessionTarget, StatusStore } from './status.js';

// The popover the composer pill opens: the session's memory status, thresholds, models, recent
// activity and actions. The TUI's `/memory` dialog shows the same things.

/** Activity entries the menu lists, newest first. */
const ACTIVITY_SHOWN = 5;

/** Props of {@link MemoryMenu}. */
interface MemoryMenuProps {
  readonly ctx: Pick<Context, 'ui' | 'dialogs' | 'toast' | 'layout'>;
  readonly store: StatusStore;
  readonly actions: Actions;
  readonly target: SessionTarget;
  readonly view: Accessor<SessionView | undefined>;
  /** Closes the popover. */
  close(): void;
}

/** The pill's popover content. */
export function MemoryMenu(props: MemoryMenuProps) {
  const ui = props.ctx.ui;
  const status = () => props.view()?.status;
  const managed = () => status()?.managed === true;
  const ready = () => props.view()?.availability === 'ready';
  const canAttach = () =>
    status()?.reason === 'backlog' && status()?.attach === undefined && !props.actions.attaching(props.target);
  const activity = () => recentActivity(props.view()?.activity ?? [], ACTIVITY_SHOWN);
  // The inert server part puts what is wrong with the options, or what failed inside the plugin,
  // here; a managed session puts its last failure here.
  const lastError = () => status()?.lastError?.message;

  /**
   * Runs an action after closing the popover, so a dialog it opens is not hidden behind it. The
   * target is read first: closing ends the render, and its props no longer follow the session.
   */
  const act = (run: (target: SessionTarget) => unknown) => () => {
    const target = props.target;
    props.close();
    void run(target);
  };

  return (
    <div class="mastra-om-menu">
      <div class="mastra-om-section">
        <h3 class="mastra-om-title">Memory</h3>
        <p class="mastra-om-summary">{statusSummary(props.view())}</p>
        <Show when={lastError()}>{message => <p class="mastra-om-error">{message()}</p>}</Show>
      </div>

      <Show when={managed() ? status() : undefined}>
        {current => (
          <dl class="mastra-om-section mastra-om-rows">
            <For each={THRESHOLDS}>
              {threshold => (
                <>
                  <dt>{threshold.title}</dt>
                  <dd>
                    {threshold.key === 'messageTokens'
                      ? thresholdUsage(current().pendingTokens, current().messageThreshold)
                      : thresholdUsage(current().observationTokens, current().observationThreshold)}
                  </dd>
                </>
              )}
            </For>
          </dl>
        )}
      </Show>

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
        <ui.Button
          size="small"
          icon="eye"
          disabled={!ready()}
          onClick={act(target => openObservations(props.ctx, props.store, target))}
        >
          View observations
        </ui.Button>
        <Show when={canAttach()}>
          <ui.Button size="small" icon="download" onClick={act(target => props.actions.attach(target))}>
            Attach memory
          </ui.Button>
        </Show>
        {/* The settings page reaches only this computer's server, so a session on another server
            gets no Settings action rather than one that edits the wrong thresholds. */}
        <Show when={isAppServer(props.target.server)}>
          <ui.Button size="small" icon="sliders" onClick={act(() => props.ctx.layout.settings(SETTINGS_PAGE))}>
            Settings
          </ui.Button>
        </Show>
        <ui.Button
          size="small"
          variant="danger"
          icon="trash"
          disabled={!managed()}
          onClick={act(target => props.actions.clear(target))}
        >
          Clear memory
        </ui.Button>
      </div>
    </div>
  );
}
