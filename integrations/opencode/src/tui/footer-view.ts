import { jsx } from '@opentui/solid/jsx-runtime';
import { createMemo } from 'solid-js';
import { footerLine } from './format.js';
import type { FooterProps } from './props.js';
import { useSessionView } from './props.js';

// Warning color from this percent, as Mastra Code's status line.
const HIGH = 90;

export default function Footer(props: FooterProps) {
  const theme = () => props.context.theme;
  const view = useSessionView(props.source, props.sessionID);
  const line = createMemo(() => footerLine(view()));

  // Empty text renders nothing, so unused parts need no `Show`.
  const part = (text: () => string, fg: () => unknown) =>
    jsx('span', {
      get style() {
        return { fg: fg() };
      },
      get children() {
        return text();
      },
    });

  const on = () => {
    const current = line();
    return current.kind === 'on' ? current : undefined;
  };
  const off = () => {
    const current = line();
    return current.kind === 'off' ? current : undefined;
  };

  const reasonText = () => {
    const reason = off()?.reason;
    return reason === undefined ? '' : ` (${reason})`;
  };
  const labelText = () => {
    const label = on()?.label;
    return label === undefined ? '' : ` ${label}`;
  };

  return jsx('box', {
    // Lets a render test tell "hidden" from "not loaded yet".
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
