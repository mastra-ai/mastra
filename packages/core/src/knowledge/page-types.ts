import { KnowledgeSequenceSchemaInvalidError } from '../storage/domains/knowledge';
import type { KnowledgePageFacts } from '../storage/domains/knowledge/pages';
import type { KnowledgeScopeRules } from './access';
import type { CompiledKnowledgeScopes } from './declarations';
import { knowledgeTypeRules } from './item-types';
import type { KnowledgeSchemaRuntime } from './schema-runtime';

/** Undefined inherits the scope; null means the stored sensitivity cannot be established. */
export async function knowledgePageRules(
  compiled: CompiledKnowledgeScopes,
  address: string,
  page: KnowledgePageFacts,
  schemas?: KnowledgeSchemaRuntime,
): Promise<KnowledgeScopeRules | null | undefined> {
  if (!page.schema || !page.type || !page.schemaBinding || !schemas) return null;
  try {
    const { resolved } = await schemas.record(page.schema, page.type, { binding: page.schemaBinding });
    if (!Object.hasOwn(resolved.types ?? {}, page.type)) return null;
    const key = `${page.schema}:${page.type}`;
    const sensitive = resolved.types?.[page.type]?.sensitive;
    return knowledgeTypeRules(compiled, address, key, sensitive ? [key] : [], 'pageTypeAccess') ?? undefined;
  } catch (error) {
    if (error instanceof KnowledgeSequenceSchemaInvalidError) return null;
    throw error;
  }
}
