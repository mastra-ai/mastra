import type { AskUserOption, AskUserPayload } from '@/ds/components/ai/ask-user';

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function askUserOptions(value: unknown): AskUserOption[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const options = value.flatMap(option => {
    const optionValue = record(option);
    const label = stringValue(optionValue?.label);
    if (!label) return [];

    const normalized: AskUserOption = { label };
    const description = stringValue(optionValue?.description);
    if (description) normalized.description = description;
    if (optionValue?.recommended === true) normalized.recommended = true;
    return [normalized];
  });

  return options.length > 0 ? options : undefined;
}

/** An `ask_user` question (its args or suspend payload), or undefined when it asks nothing. */
export function askUserPayload(input: unknown): AskUserPayload | undefined {
  const payload = record(input);
  const question = stringValue(payload?.question);
  if (!question) return undefined;

  const options = askUserOptions(payload?.options);
  const selectionMode = payload?.selectionMode === 'multi_select' ? 'multi_select' : 'single_select';

  return { question, ...(options ? { options, selectionMode } : {}) };
}
