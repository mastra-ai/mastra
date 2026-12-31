import { shutdownHandoffCases } from '../../../packages/core/src/mastra/test-utils/shutdown-handoff-cases';
import { REDIS_URL } from '../test-fixtures/harness';
import { RedisStreamsPubSub } from './index';

shutdownHandoffCases(prefix => new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix: prefix, blockMs: 50 }));
