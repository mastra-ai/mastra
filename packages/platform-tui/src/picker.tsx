import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { useState } from 'react';
import { safeText } from './conversation.js';

export const colors = { accent: '#a78bfa', muted: '#8b8799', border: '#514b61', success: '#16c858', error: '#DC5663' };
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
  onSelect,
  onCommand,
}: {
  title: string;
  items: Choice[];
  height: number;
  notice: string;
  onSelect: (id: string) => void;
  onCommand: (value: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const matches = query.startsWith('/')
    ? items
    : items.filter(item => `${item.name} ${item.id}`.toLowerCase().includes(query.toLowerCase()));
  const selected = Math.min(cursor, Math.max(0, matches.length - 1));
  const visibleCount = Math.max(1, Math.floor((height - 8) / 2));
  const start = Math.max(0, selected - visibleCount + 1);
  useInput((_input, key) => {
    if (key.downArrow) setCursor(Math.min(selected + 1, matches.length - 1));
    if (key.upArrow) setCursor(Math.max(0, selected - 1));
  });
  return (
    <Box flexDirection="column" height={height} paddingX={1}>
      <Text bold color={colors.accent}>
        {title}
      </Text>
      <Text color={colors.muted}>{safeText(notice)}</Text>
      <Box flexDirection="column" flexGrow={1} overflow="hidden" marginTop={1}>
        {matches.slice(start, start + visibleCount).map((item, index) => (
          <Box key={item.id} flexDirection="column">
            <Text
              color={start + index === selected ? colors.accent : undefined}
              bold={start + index === selected}
              wrap="truncate-end"
            >
              {start + index === selected ? '› ' : '  '}
              {safeText(item.name)}
            </Text>
            <Text dimColor wrap="truncate-end">
              {' '}
              {safeText(item.description ?? item.id)}
            </Text>
          </Box>
        ))}
        {matches.length === 0 && <Text dimColor>No matches.</Text>}
      </Box>
      <Box borderStyle="round" borderColor={colors.accent} paddingX={1} height={3} overflow="hidden">
        <Text color={colors.accent}>› </Text>
        <TextInput
          value={query}
          onChange={value => {
            setQuery(value);
            setCursor(0);
          }}
          placeholder="Filter, or /help"
          onSubmit={value => {
            if (value.startsWith('/')) {
              onCommand(value);
              setQuery('');
            } else if (matches[selected]) onSelect(matches[selected].id);
          }}
        />
      </Box>
      <Text dimColor>↑↓ select · Enter open · {matches.length} results</Text>
    </Box>
  );
}
