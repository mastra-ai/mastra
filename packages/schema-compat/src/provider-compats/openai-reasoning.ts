import { isOpenAICompatibleModel, OpenAISchemaCompatLayer } from './openai';

/** OpenAI o-series models. They follow the same schema rules as other OpenAI models. */
export class OpenAIReasoningSchemaCompatLayer extends OpenAISchemaCompatLayer {
  shouldApply(): boolean {
    return this.isReasoningModel() && isOpenAICompatibleModel(this.getModel());
  }
}
