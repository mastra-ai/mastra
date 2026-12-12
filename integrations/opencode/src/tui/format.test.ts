import { describe, expect, it } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import type { RpcStatus } from '../rpc.js';
import type { SessionView } from '../ui/view-state.js';
import { footerLine, statusSummary } from './format.js';

// The shared status line is tested through the desktop's wording in src/gui/format.test.ts; this
// covers the TUI's own hints and the dialog summary.

const ready = (patch: Partial<RpcStatus>): SessionView => ({
  sessionID: 'ses_a',
  availability: 'ready',
  status: status(patch),
  activity: [],
});

describe('TUI status text', () => {
  it('points at /memory where the desktop points at its menu', () => {
    expect(footerLine(ready({ managed: false, reason: 'backlog' }))).toEqual({
      kind: 'off',
      reason: 'run /memory attach',
    });
    expect(footerLine(ready({ managed: false, reason: 'error' }))).toEqual({
      kind: 'off',
      reason: 'error, see /memory',
    });
    expect(statusSummary(ready({ managed: false, reason: 'backlog' }))).toContain('Run /memory attach');
  });
});
