import { ErrorCategory, ErrorDomain, MastraError } from '@internal/core/error';

// Only the calling tool should see references, suggestions and recovery hints from the message.
export class KnowledgeToolInputError extends MastraError {
  constructor(id: `KNOWLEDGE_${Uppercase<string>}`, text: string) {
    super({ id, domain: ErrorDomain.TOOL, category: ErrorCategory.USER, text });
  }

  override toJSON() {
    return { ...super.toJSON(), message: this.id };
  }

  override toJSONDetails() {
    return { ...super.toJSONDetails(), message: this.id };
  }
}
