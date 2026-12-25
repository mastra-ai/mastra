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
    const { definitions } = await schemas.record(page.schema, page.type, { binding: page.schemaBinding });
    const type = page.type;
    const declared = definitions.filter(definition => Object.hasOwn(definition.types ?? {}, type));
    if (!declared.length) return null;
    const key = `${page.schema}:${type}`;
    // Several saved definitions can share a revision, so any that marks the type sensitive wins.
    const sensitive = declared.some(definition => definition.types?.[type]?.sensitive);
    return knowledgeTypeRules(compiled, address, key, sensitive ? [key] : [], 'pageTypeAccess') ?? undefined;
  } catch (error) {
    if (error instanceof KnowledgeSequenceSchemaInvalidError) return null;
    throw error;
  }
}
