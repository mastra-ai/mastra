import type { JsonSchema } from '@/utils/json-schema';

/** Conditions test variables, so there is nothing to build them from without any. */
export const canSetDisplayConditions = (schema?: JsonSchema) => Object.keys(schema?.properties ?? {}).length > 0;
