import { Text, useInput } from 'ink';
import { useState } from 'react';
import { safeText } from '../conversation.js';
import { useTheme } from '../theme.js';

/**
 * Single-line input that only ever consumes text and editing keys. Control and meta chords,
 * Escape, Tab and paging are left to the workspace, so shortcuts never leak into a draft.
 */
export function TextField({
  value,
  onChange,
  onSubmit,
  focus,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  focus: boolean;
  placeholder?: string;
}) {
  const theme = useTheme();
  const [state, setState] = useState({ value, cursor: value.length });
  // A value replaced from outside (cleared after sending, restored after a failure) puts the cursor at the end.
  if (state.value !== value) setState({ value, cursor: value.length });
  const cursor = Math.min(state.cursor, value.length);
  function edit(next: string, nextCursor: number) {
    setState({ value: next, cursor: nextCursor });
    onChange(next);
  }
  useInput(
    (input, key) => {
      if (key.ctrl || key.meta || key.escape || key.tab || key.upArrow || key.downArrow) return;
      if (key.pageUp || key.pageDown) return;
      if (key.return) return onSubmit(value);
      if (key.leftArrow) return setState({ value, cursor: Math.max(0, cursor - 1) });
      if (key.rightArrow) return setState({ value, cursor: Math.min(value.length, cursor + 1) });
      if (key.home) return setState({ value, cursor: 0 });
      if (key.end) return setState({ value, cursor: value.length });
      if (key.backspace || key.delete) {
        if (cursor > 0) edit(value.slice(0, cursor - 1) + value.slice(cursor), cursor - 1);
        return;
      }
      const text = safeText(input.replace(/[\r\n\t]+/g, ' '));
      if (text) edit(value.slice(0, cursor) + text + value.slice(cursor), cursor + text.length);
    },
    { isActive: focus },
  );
  if (!value) {
    return (
      <Text color={theme.muted}>
        {focus ? <Text inverse> </Text> : null}
        {placeholder}
      </Text>
    );
  }
  if (!focus) return <Text color={theme.text}>{value}</Text>;
  return (
    <Text color={theme.text}>
      {value.slice(0, cursor)}
      <Text inverse>{value[cursor] ?? ' '}</Text>
      {value.slice(cursor + 1)}
    </Text>
  );
}
