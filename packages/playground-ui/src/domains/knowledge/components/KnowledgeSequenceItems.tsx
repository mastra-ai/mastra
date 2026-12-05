import {
  KnowledgeSequenceItemsFilters,
  KnowledgeSequenceItemsList,
  KnowledgeSequenceItemsPagination,
  KnowledgeSequenceItemsRoot,
  KnowledgeSequenceItemsSchema,
} from './KnowledgeSequenceItemParts';

export type { KnowledgeSequenceTypeFilter } from './KnowledgeSequenceItemParts';

/** A sequence page's items: compose `Root` with `Schema`, `Filters`, `List` and `Pagination`; the host passes their data. */
export const KnowledgeSequenceItems = Object.assign(KnowledgeSequenceItemsRoot, {
  Root: KnowledgeSequenceItemsRoot,
  Schema: KnowledgeSequenceItemsSchema,
  Filters: KnowledgeSequenceItemsFilters,
  List: KnowledgeSequenceItemsList,
  Pagination: KnowledgeSequenceItemsPagination,
});
