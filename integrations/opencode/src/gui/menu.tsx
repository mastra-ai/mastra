import type { Context } from '@opencode/plugin/gui';
import { For, Show } from 'solid-js';
import type { Accessor } from 'solid-js';
import { SETTINGS_PAGE } from '../host/gui-host.js';
import { attachSession, clearMemory } from './actions.js';
import {
  MODEL_HINT,
  THRESHOLDS,
  activityText,
  modelText,
  recentActivity,
  relativeTime,
  statusSummary,
  thresholdUsage,
} from './format.js';
import { openObservations } from './observations.js';
import type { SessionTarget, StatusStore } from './status.js';
import type { SessionView } from './view-state.js';

// The popover the composer pill opens: the session's memory status, thresholds, models, recent
// activity and actions. The TUI's `/memory` dialog shows the same things.

/** Activity entries the menu lists, newest first. */
const ACTIVITY_SHOWN = 5;

/** Props of {@link MemoryMenu}. */
export interface MemoryMenuProps {
  readonly ctx: Pick<Context, 'ui' | 'dialogs' | 'toast' | 'layout'>;
  readonly store: StatusStore;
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
  const canAttach = () => status()?.reason === 'backlog' && status()?.attach === undefined;
  const activity = () => recentActivity(props.view()?.activity ?? [], ACTIVITY_SHOWN);
  // The inert server part puts the invalid options message here; a managed session puts its
  // last failure here.
  const lastError = () => status()?.lastError?.message;

  /** Runs an action after closing the popover, so a dialog it opens is not hidden behind it. */
  const act = (run: () => unknown) => () => {
    props.close();
    void run();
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
                  <span class="mastra-om-entry">{activityText(entry)}</span>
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
          onClick={act(() => openObservations(props.ctx, props.store, props.target))}
        >
          View observations
        </ui.Button>
        <Show when={canAttach()}>
          <ui.Button
            size="small"
            icon="download"
            onClick={act(() => attachSession(props.ctx, props.store, props.target))}
          >
            Attach session
          </ui.Button>
        </Show>
        <ui.Button size="small" icon="sliders" onClick={act(() => props.ctx.layout.settings(SETTINGS_PAGE))}>
          Settings
        </ui.Button>
        <ui.Button
          size="small"
          variant="danger"
          icon="trash"
          disabled={!managed()}
          onClick={act(() => clearMemory(props.ctx, props.store, props.target))}
        >
          Clear memory
        </ui.Button>
      </div>
    </div>
  );
}
