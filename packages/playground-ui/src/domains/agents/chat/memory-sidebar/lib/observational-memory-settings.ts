import type { GetMemoryConfigResponse, GetObservationalMemoryResponse } from '@mastra/client-js';

type ObservationalMemoryRecord = NonNullable<GetObservationalMemoryResponse['record']>;
type ObservationalMemoryConfig = NonNullable<NonNullable<GetMemoryConfigResponse['config']>['observationalMemory']>;
type ThresholdValue = number | { min: number; max: number };

export type ModelRouting = Array<{ upTo: number; model: string }>;

/** The model and threshold one observational memory role (observer or reflector) runs with. */
export interface ObservationalMemoryRoleSettings {
  /** The model name, "Auto (tiered)" for routing without a fixed model, or undefined when none is configured. */
  model?: string;
  routing?: ModelRouting;
  /** In adaptive mode, the threshold configured for this role inside the shared budget. */
  baseThreshold?: number;
}

export interface ObservationalMemorySettings {
  observer: ObservationalMemoryRoleSettings;
  reflector: ObservationalMemoryRoleSettings;
  /** The token budget messages and observations share in adaptive mode; 0 otherwise. */
  totalBudget: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Reads a nested field from settings whose shape the server does not guarantee. */
const readField = (source: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), source);

const isRoute = (value: unknown): value is ModelRouting[number] =>
  isRecord(value) && typeof value.upTo === 'number' && typeof value.model === 'string';

const readRouting = (value: unknown): ModelRouting | undefined => {
  if (!Array.isArray(value) || !value.every(isRoute)) return undefined;
  return value.map(({ upTo, model }) => ({ upTo, model }));
};

const firstDefined = (...values: unknown[]) => values.find(value => value !== undefined && value !== null);

const modelLabel = (model: unknown, routing: ModelRouting | undefined) => {
  if (typeof model === 'string') return model;
  if (routing?.length) return 'Auto (tiered)';
  return undefined;
};

const baseThresholdValue = (threshold: ThresholdValue | undefined, defaultValue: number) => {
  if (!threshold) return defaultValue;
  if (typeof threshold === 'number') return threshold;
  return threshold.min;
};

const maxThresholdValue = (threshold: ThresholdValue | undefined, defaultValue: number) => {
  if (!threshold) return defaultValue;
  if (typeof threshold === 'number') return threshold;
  return threshold.max;
};

function roleSettings({
  record,
  agentConfig,
  role,
}: {
  record: ObservationalMemoryRecord | undefined;
  agentConfig: ObservationalMemoryConfig | undefined;
  role: 'observation' | 'reflection';
}): Omit<ObservationalMemoryRoleSettings, 'baseThreshold'> {
  const recordConfig = record?.config;
  const routing = readRouting(
    firstDefined(
      readField(recordConfig, `${role}ModelRouting`),
      readField(recordConfig, role, 'routing'),
      readField(agentConfig, `${role}ModelRouting`),
      readField(agentConfig, role, 'routing'),
    ),
  );
  const model = firstDefined(
    readField(recordConfig, `${role}Model`),
    readField(recordConfig, role, 'model'),
    readField(agentConfig, `${role}Model`),
    readField(agentConfig, 'model'),
    readField(agentConfig, role, 'model'),
  );

  return { model: modelLabel(model, routing), routing };
}

/**
 * Which models observe and reflect, and the thresholds they run at. The settings stored on the record
 * win over the agent configuration, which applies to threads that have not been observed yet.
 */
export function getObservationalMemorySettings({
  record,
  agentConfig,
}: {
  record: ObservationalMemoryRecord | undefined;
  agentConfig: ObservationalMemoryConfig | undefined;
}): ObservationalMemorySettings {
  const messageTokens = agentConfig?.messageTokens;
  const isAdaptive = messageTokens !== undefined && typeof messageTokens !== 'number';
  const observer = roleSettings({ record, agentConfig, role: 'observation' });
  const reflector = roleSettings({ record, agentConfig, role: 'reflection' });

  if (!isAdaptive) {
    return { observer, reflector, totalBudget: 0 };
  }

  return {
    observer: { ...observer, baseThreshold: baseThresholdValue(messageTokens, 30000) },
    reflector: { ...reflector, baseThreshold: baseThresholdValue(agentConfig?.observationTokens, 40000) },
    totalBudget: maxThresholdValue(messageTokens, 30000),
  };
}
