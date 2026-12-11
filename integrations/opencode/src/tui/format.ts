import { statusLine, statusSummary as summary } from '../ui/format.js';
import type { OffHints, StatusLine } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';

// The TUI's wording of the shared status text in src/ui/format.ts: its hints name the `/memory`
// command, which the desktop part does not have.

/** The TUI's hints: the `/memory` command. */
const HINTS: OffHints = {
  backlog: 'run /memory attach',
  error: 'error, see /memory',
  attach: 'Run /memory attach to observe it in batches.',
};

/** The footer line of a session, split so the view can color each part; see `statusLine`. */
export function footerLine(view: SessionView | undefined): StatusLine {
  return statusLine(view, HINTS);
}

/** A one-line status summary for the `/memory` dialog. */
export function statusSummary(view: SessionView | undefined): string {
  return summary(view, HINTS);
}
