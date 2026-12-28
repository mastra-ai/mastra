import type { KVNamespace } from '@cloudflare/workers-types';
import type { TABLE_NAMES } from '@mastra/core/storage';
import { expectTypeOf, test } from 'vitest';
import type { CloudflareDomainBindingsConfig, CloudflareWorkersConfig } from './types';

test('Workers and standalone domains accept pre-Vault namespaces but still require threads', () => {
  type Existing = Record<Exclude<TABLE_NAMES, 'mastra_vault_sessions' | 'mastra_vault_grants'>, KVNamespace>;
  type Bindings = CloudflareWorkersConfig['bindings'] & CloudflareDomainBindingsConfig['bindings'];
  expectTypeOf<Existing>().toExtend<Bindings>();
  expectTypeOf<Omit<Existing, 'mastra_threads'>>().not.toExtend<Bindings>();
});
