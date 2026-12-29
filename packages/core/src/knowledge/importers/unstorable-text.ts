import type { KnowledgeStorage } from '../../storage/domains/knowledge/base';

/** Half of a UTF-16 pair. Saving text writes UTF-8, which has no form for it, so it would come back changed. */
export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Finds the first of an item's fields with text `storage` can't save as it is, in keys and nested values too. */
export function unstorableFieldFinder(
  storage: KnowledgeStorage,
): (fields: object, skip?: readonly string[]) => string | undefined {
  const refusesNul = storage.getCapabilities().cannotSaveNulText === true;
  const bad = (text: string) => LONE_SURROGATE.test(text) || (refusesNul && text.includes('\u0000'));
  return (fields, skip = []) => {
    for (const [field, value] of Object.entries(fields)) {
      if (skip.includes(field)) continue;
      const pending: unknown[] = [value];
      while (pending.length) {
        const next = pending.pop();
        if (typeof next === 'string') {
          if (bad(next)) return field;
        } else if (Array.isArray(next)) {
          for (const item of next) pending.push(item);
        } else if (next && typeof next === 'object') {
          for (const [key, item] of Object.entries(next)) pending.push(key, item);
        }
      }
    }
    return undefined;
  };
}

/** `text` with a replacement character for what a store can't save, for listing a refused item by its ID. */
export function storableText(text: string): string {
  return text.replaceAll('\u0000', '\ufffd').replace(new RegExp(LONE_SURROGATE, 'g'), '\ufffd');
}
