import { describe, expect, it, vi } from 'vitest';
import { handleYoloCommand } from '../yolo.js';

function ctxWith(yolo: boolean, set: (updates: unknown) => Promise<void>) {
  return {
    state: { session: { state: { get: () => ({ yolo }), set: vi.fn(set) } } },
    showInfo: vi.fn(),
    showError: vi.fn(),
  } as any;
}

describe('handleYoloCommand', () => {
  it('toggles Auto-approve and says so', async () => {
    const ctx = ctxWith(true, async () => {});
    await handleYoloCommand(ctx);
    expect(ctx.state.session.state.set).toHaveBeenCalledWith({ yolo: false });
    expect(ctx.showInfo).toHaveBeenCalledWith('YOLO mode OFF — tools require approval');
    expect(ctx.showError).not.toHaveBeenCalled();
  });

  it('shows a failed toggle as an error instead of rejecting', async () => {
    const ctx = ctxWith(true, async () => {
      throw new Error('Auto-approve is off, but its "Always allow" choices could not be cleared from the thread.');
    });
    await expect(handleYoloCommand(ctx)).resolves.toBeUndefined();
    expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining('could not be cleared'));
    expect(ctx.showInfo).not.toHaveBeenCalled();
  });
});
