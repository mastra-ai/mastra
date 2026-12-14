import { Box, Text } from 'ink';
import { domains } from '../navigation.js';
import type { DomainId } from '../navigation.js';
import { useTheme } from '../theme.js';

export function railWidth(columns: number): number {
  return columns < 100 ? 5 : 20;
}

/** Persistent section navigation; collapses to numbered initials on narrow terminals. */
export function Rail({
  domain,
  focused,
  collapsed,
  height,
}: {
  domain: DomainId;
  focused: boolean;
  collapsed: boolean;
  height: number;
}) {
  const theme = useTheme();
  return (
    <Box
      flexDirection="column"
      width={collapsed ? 5 : 20}
      height={height}
      paddingX={1}
      borderStyle="single"
      borderTop={false}
      borderBottom={false}
      borderLeft={false}
      borderColor={focused ? theme.accent : theme.borderMuted}
    >
      {domains.map((item, index) => {
        const current = item.id === domain;
        return (
          <Text
            key={item.id}
            color={current ? theme.accent : theme.secondary}
            backgroundColor={current && focused ? theme.selectedBackground : undefined}
            bold={current}
            wrap="truncate-end"
          >
            {collapsed ? `${index + 1}${item.label[0]}` : `${current ? '▸' : ' '} ${index + 1} ${item.label}`}
          </Text>
        );
      })}
    </Box>
  );
}
