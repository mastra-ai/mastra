/** Split SSE events without rescanning or copying an unfinished event on each read. */
export function createSseEventSplitter() {
  let parts: string[] = [];
  // Hold the final newline separately so a delimiter split across reads can be
  // recognized without joining the accumulated event.
  let pendingNewline = false;
  let previousEndedWithCR = false;

  return (text: string, isFinal = false): string[] => {
    const events: string[] = [];
    let start = 0;

    // A CR ends a line immediately. If its LF arrives in the next read, don't count it twice.
    if (text && (previousEndedWithCR || text.includes('\r'))) {
      if (previousEndedWithCR && text.startsWith('\n')) text = text.slice(1);
      previousEndedWithCR = text.endsWith('\r');
      text = text.replace(/\r\n?/g, '\n');
    }

    if (text) {
      if (pendingNewline) {
        if (text.startsWith('\n')) {
          events.push(parts.join('').replace(/^\n+/, ''));
          parts = [];
          start = 1;
        } else {
          parts.push('\n');
        }
        pendingNewline = false;
      }

      let separator: number;
      while ((separator = text.indexOf('\n\n', start)) !== -1) {
        parts.push(text.slice(start, separator));
        events.push(parts.join('').replace(/^\n+/, ''));
        parts = [];
        start = separator + 2;
      }

      if (start < text.length) {
        pendingNewline = text.endsWith('\n');
        const end = pendingNewline ? text.length - 1 : text.length;
        if (start < end) parts.push(text.slice(start, end));
      }
    }

    if (isFinal) {
      if (pendingNewline) parts.push('\n');
      events.push(parts.join('').replace(/^\n+/, ''));
      parts = [];
      pendingNewline = false;
    }

    return events;
  };
}
