import type { GetMemoryConfigResponse } from '@mastra/client-js';
import { z } from 'zod';
import { Badge } from '../../../ds/components/Badge';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../../ds/components/Collapsible';
import { DisclosureChevron } from '../../../ds/components/DisclosureChevron';
import { KeyValueList } from '../../../ds/components/KeyValueList';
import { Txt } from '../../../ds/components/Txt';

interface MemoryConfigSection {
  title: string;
  items: Array<{ label: string; value: string | number | boolean }>;
}

const recallDisplayValueSchema = z.union([z.string(), z.number()]).optional().catch('Unavailable');

const semanticRecallDisplaySchema = z.object({
  scope: recallDisplayValueSchema,
  topK: recallDisplayValueSchema,
  messageRange: z.union([
    z.object({ before: recallDisplayValueSchema, after: recallDisplayValueSchema }),
    recallDisplayValueSchema,
  ]),
});

function formatRecallMessageRange(messageRange: z.infer<typeof semanticRecallDisplaySchema>['messageRange']) {
  if (typeof messageRange === 'string') return messageRange;
  const before = typeof messageRange === 'object' ? messageRange.before : messageRange;
  const after = typeof messageRange === 'object' ? messageRange.after : messageRange;
  return `${before ?? 1} before, ${after ?? 1} after`;
}

function formatThreshold(threshold: number | { min: number; max: number } | undefined) {
  if (threshold === undefined) return 'Default';
  if (typeof threshold === 'number') return `${threshold.toLocaleString()} tokens`;
  return `${threshold.min.toLocaleString()}–${threshold.max.toLocaleString()} tokens`;
}

function getMemorySections(config: NonNullable<GetMemoryConfigResponse['config']>) {
  const sections: MemoryConfigSection[] = [
    {
      title: 'General',
      items: [
        { label: 'Status', value: true },
        { label: 'Last Messages', value: config.lastMessages ?? 'Default' },
        { label: 'Auto-generate Titles', value: 'generateTitle' in config && Boolean(config.generateTitle) },
      ],
    },
  ];

  if (config.semanticRecall) {
    const semanticRecall = semanticRecallDisplaySchema.safeParse(
      config.semanticRecall === true ? {} : config.semanticRecall,
    );
    if (semanticRecall.success) {
      sections.push({
        title: 'Semantic Recall',
        items: [
          { label: 'Status', value: true },
          { label: 'Scope', value: semanticRecall.data.scope ?? 'resource' },
          { label: 'Top K Results', value: semanticRecall.data.topK ?? 4 },
          { label: 'Message Range', value: formatRecallMessageRange(semanticRecall.data.messageRange) },
        ],
      });
    } else {
      sections.push({ title: 'Semantic Recall', items: [{ label: 'Configuration', value: 'Unavailable' }] });
    }
  }

  const observationalMemory = config.observationalMemory;
  if (observationalMemory?.enabled) {
    sections.push({
      title: 'Observational Memory',
      items: [
        { label: 'Status', value: true },
        { label: 'Scope', value: observationalMemory.scope ?? 'thread' },
        { label: 'Message Tokens', value: formatThreshold(observationalMemory.messageTokens) },
        { label: 'Observation Tokens', value: formatThreshold(observationalMemory.observationTokens) },
        ...(observationalMemory.observationModel
          ? [{ label: 'Observation Model', value: observationalMemory.observationModel }]
          : []),
        ...(observationalMemory.reflectionModel
          ? [{ label: 'Reflection Model', value: observationalMemory.reflectionModel }]
          : []),
      ],
    });
  }

  return sections;
}

function formatMemoryValue(value: string | number | boolean) {
  if (typeof value === 'boolean') return value ? 'Enabled' : 'Disabled';
  return value;
}

function MemoryConfigFields({ items }: Pick<MemoryConfigSection, 'items'>) {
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

export function AgentMemorySettings({ config }: { config: NonNullable<GetMemoryConfigResponse['config']> }) {
  return (
    <div className="flex flex-col gap-3">
      {getMemorySections(config).map(section =>
        section.title === 'General' ? (
          <MemoryConfigFields key={section.title} items={section.items} />
        ) : (
          <Collapsible key={section.title} defaultOpen={section.title !== 'Observational Memory'}>
            <CollapsibleTrigger>
              <Txt as="span" variant="body-sm">
                {section.title}
              </Txt>
              <DisclosureChevron direction="right" className="ml-auto size-4" />
            </CollapsibleTrigger>
            <CollapsibleContent gap="field">
              <MemoryConfigFields items={section.items} />
            </CollapsibleContent>
          </Collapsible>
        ),
      )}
    </div>
  );
}
