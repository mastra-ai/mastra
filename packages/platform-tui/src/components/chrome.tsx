import { Box, Text } from 'ink';
import type { ReactNode } from 'react';
import { describeError, safeText } from '../conversation.js';
import { useTheme } from '../theme.js';

export function Header({ width, title, context }: { width: number; title?: string; context?: string }) {
  const theme = useTheme();
  return (
    <Box
      width={width}
      height={2}
      paddingX={1}
      justifyContent="space-between"
      borderStyle="single"
      borderTop={false}
      borderLeft={false}
      borderRight={false}
      borderColor={theme.borderMuted}
    >
      <Text wrap="truncate-end">
        <Text bold color={theme.accent}>
          mastra
        </Text>
        <Text color={theme.muted}> platform</Text>
        {title ? <Text color={theme.text}> · {safeText(title)}</Text> : null}
      </Text>
      {context ? (
        <Text color={theme.muted} wrap="truncate-start">
          {safeText(context)}
        </Text>
      ) : null}
    </Box>
  );
}

export function Footer({ hints, notice }: { hints: string; notice?: string }) {
  const theme = useTheme();
  return (
    <Box height={1} paddingX={1}>
      <Text wrap="truncate-end">
        {notice ? <Text color={theme.warning}>{safeText(notice)} · </Text> : null}
        <Text color={theme.muted}>{hints}</Text>
      </Text>
    </Box>
  );
}

export function SectionTitle({ title, note }: { title: string; note?: string }) {
  const theme = useTheme();
  return (
    <Box flexDirection="column">
      <Text bold color={theme.text} wrap="truncate-end">
        {safeText(title)}
      </Text>
      {note ? (
        <Text color={theme.muted} wrap="truncate-end">
          {safeText(note)}
        </Text>
      ) : null}
    </Box>
  );
}

/** Text entry bar styled like Mastra Code's prompt: a rule above and below, a mint marker when focused. */
export function Composer({ focused, children }: { focused: boolean; children: ReactNode }) {
  const theme = useTheme();
  return (
    <Box
      height={3}
      paddingX={1}
      borderStyle="single"
      borderLeft={false}
      borderRight={false}
      borderColor={focused ? theme.accent : theme.border}
      overflow="hidden"
    >
      <Text color={focused ? theme.accent : theme.muted}>› </Text>
      {children}
    </Box>
  );
}

export type ViewState =
  | { kind: 'loading'; message: string }
  | { kind: 'empty'; message: string }
  | { kind: 'denied'; message: string }
  | { kind: 'unsupported'; message: string }
  | { kind: 'not-implemented'; message: string }
  /** Exists, but the service hasn't made it readable yet (for example, a trace still being indexed). */
  | { kind: 'pending'; message: string }
  /** Can't be read until local configuration is fixed; nothing was requested. */
  | { kind: 'setup'; message: string }
  | { kind: 'error'; message: string };

/** Keeps refused, unsupported and failed reads distinct from a successful empty result. */
export function errorState(error: unknown): ViewState {
  const status =
    typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
      ? error.status
      : undefined;
  const message = describeError(error);
  if (status === 401 || status === 403) return { kind: 'denied', message };
  if (status === 501) return { kind: 'unsupported', message };
  return { kind: 'error', message };
}

const stateLabels: Record<ViewState['kind'], string> = {
  loading: 'Loading',
  empty: 'Empty',
  denied: 'Access denied',
  unsupported: 'Not supported',
  'not-implemented': 'Not available yet',
  pending: 'Not indexed yet',
  setup: 'Setup required',
  error: 'Failed',
};

export function StateView({ state }: { state: ViewState }) {
  const theme = useTheme();
  const color =
    state.kind === 'error' || state.kind === 'denied'
      ? theme.error
      : state.kind === 'unsupported' ||
          state.kind === 'not-implemented' ||
          state.kind === 'pending' ||
          state.kind === 'setup'
        ? theme.warning
        : theme.muted;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={color} bold>
        {state.kind === 'loading' ? '◌ ' : state.kind === 'empty' ? '○ ' : '● '}
        {stateLabels[state.kind]}
      </Text>
      <Text color={theme.secondary} wrap="wrap">
        {safeText(state.message)}
      </Text>
    </Box>
  );
}
