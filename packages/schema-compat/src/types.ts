export type ModelInformation = {
  modelId: string;
  provider: string;
  supportsStructuredOutputs: boolean;
  /** AI SDK model specification version, such as `v4` for AI SDK 7 models. */
  specificationVersion?: string;
};
