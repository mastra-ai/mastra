import type { SlashCommandContext } from './types.js';

type YoloToggleContext = Pick<SlashCommandContext, 'showInfo' | 'showError'> & {
  state: Pick<SlashCommandContext['state'], 'session'>;
};

/**
 * Toggle Auto-approve. Turning it off can fail when the thread's saved
 * "Always allow" choices cannot be cleared; show that instead of letting the
 * rejection escape and stop the TUI.
 */
export async function handleYoloCommand(ctx: YoloToggleContext): Promise<void> {
  const current = (ctx.state.session.state.get() as any)?.yolo === true;
  try {
    await ctx.state.session.state.set({ yolo: !current } as any);
  } catch (error) {
    ctx.showError(error instanceof Error ? error.message : String(error));
    return;
  }
  ctx.showInfo(!current ? 'YOLO mode ON — tools auto-approved' : 'YOLO mode OFF — tools require approval');
}
