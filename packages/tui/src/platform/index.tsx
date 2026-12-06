import { createCliRenderer } from '@opentui/core';
import { createRoot } from '@opentui/react';

import { PlatformApp } from './app';
import { PlatformAuth } from './auth';

/**
 * Signs in to Mastra Platform, lets the user pick a project and an agent, then opens a chat with it.
 * Uses `MASTRA_PLATFORM_API_URL` (default `https://platform.mastra.ai`). Resolves when the user exits.
 */
export async function renderPlatformTUI(): Promise<void> {
  const renderer = await createCliRenderer({ exitOnCtrlC: false });
  const root = createRoot(renderer);
  await new Promise<void>(resolve => {
    const exit = () => {
      root.unmount();
      renderer.destroy();
      resolve();
    };
    root.render(<PlatformApp auth={new PlatformAuth()} onExit={exit} />);
  });
}
