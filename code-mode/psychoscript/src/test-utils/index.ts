/** Test-only helpers. Not part of the package entry or its build output. */
export { SharedTestCache, TEST_SECRET } from './cache';
export {
  collect,
  programModel,
  scriptedModel,
  toolResultCount,
  toolResultSentToModel,
  type ModelCall,
  type PromptMessage,
  type Turn,
} from './model';

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
