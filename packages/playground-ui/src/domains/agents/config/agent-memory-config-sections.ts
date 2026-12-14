import type { GetMemoryConfigResponse } from '@mastra/client-js';
import { z } from 'zod';

/** The memory configuration of an agent, as the host loaded it. */
export type AgentMemoryConfigValues = NonNullable<GetMemoryConfigResponse['config']>;

export interface MemoryConfigSection {
  title: string;
  items: Array<{ label: string; value: string | number | boolean }>;
}

/** Which parts of the memory configuration a host can report; all are shown by default. */
export interface AgentMemoryConfigSupport {
  general?: boolean;
  semanticRecall?: boolean;
  observationalMemoryModels?: boolean;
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

/** The sections to show, in order, for the parts of the configuration the host can report. */
export function getMemorySections(
  config: AgentMemoryConfigValues,
  {
    general = true,
    semanticRecall: showSemanticRecall = true,
    observationalMemoryModels = true,
  }: AgentMemoryConfigSupport,
) {
  const sections: MemoryConfigSection[] = [];
  if (general)
    sections.push({
      title: 'General',
      items: [
        { label: 'Status', value: true },
        { label: 'Last Messages', value: config.lastMessages ?? 'Default' },
        { label: 'Auto-generate Titles', value: 'generateTitle' in config && Boolean(config.generateTitle) },
      ],
    });

  if (showSemanticRecall && config.semanticRecall) {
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
        ...(observationalMemoryModels && observationalMemory.observationModel
          ? [{ label: 'Observation Model', value: observationalMemory.observationModel }]
          : []),
        ...(observationalMemoryModels && observationalMemory.reflectionModel
          ? [{ label: 'Reflection Model', value: observationalMemory.reflectionModel }]
          : []),
      ],
    });
  }

  return sections;
}
