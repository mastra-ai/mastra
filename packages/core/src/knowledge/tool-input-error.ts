import { MastraError } from '@internal/core/error';
import { createKnowledgeInputErrorClass } from '@internal/core/knowledge-compat';

// Only the calling tool should see references, suggestions and recovery hints from the message.
export class KnowledgeToolInputError extends createKnowledgeInputErrorClass(MastraError) {}
