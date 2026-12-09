import type { MemoryConfigSection } from './agent-memory-config-sections';
import { Badge } from '@/ds/components/Badge';
import { KeyValueList } from '@/ds/components/KeyValueList';
import { Txt } from '@/ds/components/Txt';

function formatMemoryValue(value: string | number | boolean) {
  if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled';
  return value;
}

/** One section's settings, each with its value as a badge. */
export function AgentMemoryConfigFields({ items }: Pick<MemoryConfigSection, 'items'>) {
  return (
    <KeyValueList
      columns="even"
      data={items.map(item => ({
        key: item.label,
        label: (
          <Txt as="span" variant="body-sm">
            {item.label}
          </Txt>
        ),
        value: (
          <Badge
            variant={item.value === true ? 'success' : 'neutral'}
            indicator={typeof item.value === 'boolean' ? 'dot' : undefined}
            wrap
            className="min-w-0"
          >
            {formatMemoryValue(item.value)}
          </Badge>
        ),
      }))}
    />
  );
}
