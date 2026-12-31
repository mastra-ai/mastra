// Kept so `@mastra/factory/model-packs` still resolves after the module moved to the shared contract.
export {
  defaultModelPack,
  EMPTY_MODEL_PACK_SET,
  FACTORY_MODEL_SELECTION_SETTING,
  LEGACY_MODEL_PACK_ID,
  legacyModelPackSet,
  MODEL_ID_PATTERN,
  MODEL_PACK_MODELS_MAX,
  MODEL_PACK_NAME_MAX,
  MODEL_PACKS_MAX,
  modelIdSchema,
  modelRouteModels,
  modelSelectionRequestSchema,
  parseStoredModelSelection,
  resolveModelSelection,
  withDefaultModel,
} from '@internal/factory-contract';
export type {
  ModelPack,
  ModelPackModel,
  ModelPackSet,
  ModelRoute,
  ModelSelectionRequest,
  PhaseModel,
  ResolvedModelSelection,
  StoredModelSelection,
} from '@internal/factory-contract';
