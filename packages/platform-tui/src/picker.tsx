import { Box, Text, useInput } from 'ink';
import { useState } from 'react';
import { StateView, Composer } from './components/chrome.js';
import type { ViewState } from './components/chrome.js';
import { TextField } from './components/text-field.js';
import { safeText } from './conversation.js';
import { useTheme } from './theme.js';

export interface Choice {
  id: string;
  name: string;
  description?: string;
}

export function Picker({
  title,
  items,
  height,
  notice,
  state,
  active,
  onSelect,
  onCommand,
}: {
  title: string;
  items: Choice[];
  height: number;
  notice: string;
  /** Shown instead of the list while loading, or when the list is empty, refused or failed. */
  state?: ViewState;
  active: boolean;
  onSelect: (choice: Choice) => void;
  onCommand: (value: string) => void;
}) {
  const theme = useTheme();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const matches = query.startsWith('/')
    ? items
    : items.filter(item => `${item.name} ${item.id}`.toLowerCase().includes(query.toLowerCase()));
  const selected = Math.min(cursor, Math.max(0, matches.length - 1));
  const visibleCount = Math.max(1, Math.floor((height - 7) / 2));
  const start = Math.max(0, selected - visibleCount + 1);
  useInput(
    (_input, key) => {
      if (key.downArrow) setCursor(Math.min(selected + 1, matches.length - 1));
      if (key.upArrow) setCursor(Math.max(0, selected - 1));
    },
    { isActive: active },
  );
  return (
    <Box flexDirection="column" flexGrow={1} height={height}>
      <Text bold color={theme.text}>
        {title}
      </Text>
      <Text color={theme.muted} wrap="truncate-end">
        {safeText(notice)}
      </Text>
      <Box flexDirection="column" flexGrow={1} overflow="hidden" marginTop={1}>
        {state && !(state.kind === 'loading' && items.length > 0) && <StateView state={state} />}
        {items.length > 0 &&
          matches.slice(start, start + visibleCount).map((item, index) => {
            const isSelected = start + index === selected;
            return (
              <Box key={item.id} flexDirection="column">
                <Text
                  color={isSelected ? theme.accent : theme.text}
                  backgroundColor={isSelected && active ? theme.selectedBackground : undefined}
                  bold={isSelected}
                  wrap="truncate-end"
                >
                  {isSelected ? '▸ ' : '  '}
                  {safeText(item.name)}
                </Text>
                <Text color={theme.muted} wrap="truncate-end">
                  {'  '}
                  {safeText(item.description || item.id)}
                </Text>
              </Box>
            );
          })}
        {items.length > 0 && matches.length === 0 && (
          <Text color={theme.muted}>No matches for “{safeText(query)}”.</Text>
        )}
      </Box>
      <Composer focused={active}>
        <TextField
          value={query}
          focus={active}
          onChange={value => {
            setQuery(value);
            setCursor(0);
          }}
          placeholder="Filter, or /help"
          onSubmit={value => {
            if (value.startsWith('/')) {
              onCommand(value);
              setQuery('');
            } else if (matches[selected]) onSelect(matches[selected]);
          }}
        />
      </Composer>
      <Text color={theme.muted}>
        ↑↓ select · Enter open · {matches.length} of {items.length}
      </Text>
    </Box>
  );
}
