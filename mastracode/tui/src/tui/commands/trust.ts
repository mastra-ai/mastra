import { realpathSync } from 'node:fs';
import type { TrustGroup } from '../../workspace-trust-preview.js';
import { workspacePreview } from '../../workspace-trust-preview.js';
import {
  readWorkspaceTrust,
  resetWorkspaceTrust,
  saveWorkspaceTrust,
  WorkspaceTrustPrompt,
} from '../../workspace-trust.js';
import { showError, showInfo } from '../display.js';
import { showModalOverlay } from '../overlay.js';
import type { TUIState } from '../state.js';

function choose(
  state: TUIState,
  root: string,
  groups: TrustGroup[],
  status?: 'Trusted' | 'Not trusted' | 'Not decided',
) {
  const { ui } = state;
  return new Promise<boolean | undefined>(resolve => {
    const prompt = new WorkspaceTrustPrompt(
      root,
      groups,
      () => Math.max(12, ui.terminal.rows - 8),
      choice => {
        ui.hideOverlay();
        resolve(choice);
      },
      status,
    );
    showModalOverlay(ui, prompt, { title: 'Workspace trust' });
  });
}

export async function handleTrustCommand(state: TUIState) {
  const trust = state.workspaceTrust;
  if (!trust) return showInfo(state, 'Workspace trust is unavailable for this session.');
  try {
    const root = realpathSync(trust.projectRoot);
    const saved = readWorkspaceTrust(root);
    const status =
      trust.trusted || (saved === true && !trust.sources.length)
        ? 'Trusted'
        : saved === false
          ? 'Not trusted'
          : 'Not decided';
    const choice = await choose(state, root, workspacePreview(trust, trust.sources), status);
    if (choice === undefined) return;
    if (choice) {
      saveWorkspaceTrust(root, true);
      await trust.setTrusted(true);
      return;
    }
    try {
      // An active turn can retain the tools it received before the reload.
      if (state.session.run.isRunning() || state.session.suspensions.hasPending()) {
        state.userInitiatedAbort = true;
        state.session.abort();
      }
      resetWorkspaceTrust(root);
    } finally {
      await trust.setTrusted(false);
    }
    const remaining = workspacePreview(trust, trust.sources);
    if (!remaining.length) return showInfo(state, 'Removed trust for this folder.');
    const next = await choose(state, root, remaining);
    if (next !== undefined) saveWorkspaceTrust(root, next);
    if (next) await trust.setTrusted(true);
  } catch (error) {
    showError(state, `Could not update workspace trust: ${error instanceof Error ? error.message : String(error)}`);
  }
}
