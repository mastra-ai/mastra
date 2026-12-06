import { ProcessTerminal, TUI } from '@earendil-works/pi-tui';
import type { Terminal } from '@earendil-works/pi-tui';

import { PlatformAuth } from '@mastra/surface-engine/platform';
import { applyTerminalTheme } from '../detect-theme';
import { PlatformApp } from './app';

export interface RenderPlatformTUIOptions {
  /** Defaults to the process terminal. */
  terminal?: Terminal;
  auth?: PlatformAuth;
}

/**
 * Signs in to Mastra Platform, lets the user pick a project and an agent, then opens a chat with it.
 * Uses `MASTRA_PLATFORM_API_URL` (default `https://platform.mastra.ai`). Resolves when the user exits.
 */
export async function renderPlatformTUI(options: RenderPlatformTUIOptions = {}): Promise<void> {
  if (!options.terminal) await applyTerminalTheme();
  const tui = new TUI(options.terminal ?? new ProcessTerminal());
  await new Promise<void>(resolve => {
    const app = new PlatformApp(tui, options.auth ?? new PlatformAuth(), () => {
      app.dispose();
      tui.stop();
      resolve();
    });
    tui.start();
    void app.start();
  });
}
