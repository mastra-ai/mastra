import { Box, Text, useInput } from 'ink';
import { useState } from 'react';
import { safeText } from '../conversation.js';
import { useTheme } from '../theme.js';
import { Composer } from './chrome.js';
import { TextField } from './text-field.js';

export interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

/** Ctrl+K jump list: sections, environment scope, theme and help, filtered as you type. */
export function Palette({ items, height, active }: { items: PaletteItem[]; height: number; active: boolean }) {
  const theme = useTheme();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const matches = items.filter(item => `${item.label} ${item.hint ?? ''}`.toLowerCase().includes(query.toLowerCase()));
  const selected = Math.min(cursor, Math.max(0, matches.length - 1));
  const visible = Math.max(1, height - 6);
  const start = Math.max(0, selected - visible + 1);
  useInput(
    (_input, key) => {
      if (key.downArrow) setCursor(Math.min(matches.length - 1, selected + 1));
      if (key.upArrow) setCursor(Math.max(0, selected - 1));
    },
    { isActive: active },
  );
  return (
    <Box flexDirection="column" height={height}>
      <Text bold color={theme.accent}>
        Go to
      </Text>
      <Composer focused={active}>
        <TextField
          value={query}
          focus={active}
          placeholder="Section, environment, theme, help"
          onChange={value => {
            setQuery(value);
            setCursor(0);
          }}
          onSubmit={() => matches[selected]?.run()}
        />
      </Composer>
      <Box flexDirection="column" flexGrow={1} overflow="hidden">
        {matches.slice(start, start + visible).map((item, index) => {
          const isSelected = start + index === selected;
          return (
            <Text
              key={item.id}
              color={isSelected ? theme.accent : theme.text}
              backgroundColor={isSelected ? theme.selectedBackground : undefined}
              wrap="truncate-end"
            >
              {isSelected ? '▸ ' : '  '}
              {safeText(item.label)}
              {item.hint ? <Text color={theme.muted}> {safeText(item.hint)}</Text> : null}
            </Text>
          );
        })}
        {matches.length === 0 && <Text color={theme.muted}>Nothing matches.</Text>}
      </Box>
      <Text color={theme.muted}>↑↓ select · Enter go · Esc close</Text>
    </Box>
  );
}
