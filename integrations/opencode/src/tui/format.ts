import { statusLine, statusSummary as summary } from '../ui/format.js';
import type { OffHints, StatusLine } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';

// The desktop part has no `/memory` command, so these hints are TUI-only.
const HINTS: OffHints = {
  backlog: 'run /memory attach',
  error: 'error, see /memory',
  attach: 'Run /memory attach to observe it in batches.',
};

export function footerLine(view: SessionView | undefined): StatusLine {
  return statusLine(view, HINTS);
}

export function statusSummary(view: SessionView | undefined): string {
  return summary(view, HINTS);
}
