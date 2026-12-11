import { jsx } from '@opentui/solid/jsx-runtime';
import { createMemo } from 'solid-js';
import { footerLine } from './format.js';
import type { FooterProps } from './props.js';
import { useSessionView } from './props.js';

/** Percent at which the counter turns to the warning color, as Mastra Code's status line does. */
const HIGH = 90;

/**
 * The memory indicator under the prompt: `memory 12.3/100k 12%` with the phase while memory
 * works, or `memory: off (reason)`. One line in muted colors, so it sits beside the host's own
 * status without drawing attention.
 */
export default function Footer(props: FooterProps) {
  /** The host theme; a getter so a theme switch recolors the line. */
  const theme = () => props.context.theme;
  const view = useSessionView(props.source, props.sessionID);
  const line = createMemo(() => footerLine(view()));

  /** One styled part; empty text renders nothing, so unused parts need no `Show`. */
  const part = (text: () => string, fg: () => unknown) =>
    jsx('span', {
      get style() {
        return { fg: fg() };
      },
      get children() {
        return text();
      },
    });

  /** The line while memory is on, else undefined. */
  const on = () => {
    const current = line();
    return current.kind === 'on' ? current : undefined;
  };
  /** The line while memory is off, else undefined. */
  const off = () => {
    const current = line();
    return current.kind === 'off' ? current : undefined;
  };

  /** ` (reason)` while memory is off with a reason, else empty. */
  const reasonText = () => {
    const reason = off()?.reason;
    return reason === undefined ? '' : ` (${reason})`;
  };
  /** ` 12%` while memory is on with a capacity, else empty. */
  const percentText = () => {
    const percent = on()?.percent;
    return percent === undefined ? '' : ` ${percent}%`;
  };
  /** ` observing` or ` attaching 2/5` while memory works, else empty. */
  const labelText = () => {
    const label = on()?.label;
    return label === undefined ? '' : ` ${label}`;
  };

  return jsx('box', {
    // Lets a test tell a hidden indicator from one whose module has not loaded yet.
    id: 'mastra-om-footer',
    flexShrink: 0,
    get visible() {
      return line().kind !== 'hidden';
    },
    onMouseUp: () => props.onOpen(),
    children: jsx('text', {
      wrapMode: 'none',
      children: [
        part(
          () => (off() ? 'memory: off' : 'memory '),
          () => (off() ? theme().text.muted : theme().text.faint),
        ),
        part(reasonText, () => theme().text.faint),
        part(
          () => on()?.counter ?? '',
          () => ((on()?.percent ?? 0) >= HIGH ? theme().text.feedback.warning.base : theme().text.muted),
        ),
        part(percentText, () => theme().text.faint),
        // Mastra Code's mark for buffered work that activation will move out of the prompt.
        part(
          () => (on()?.buffered ? ' ↓' : ''),
          () => theme().text.faint,
        ),
        part(labelText, () => theme().text.muted),
      ],
    }),
  });
}
