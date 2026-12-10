import type { RedisConfig } from './types';

export function isClientConfig(config: RedisConfig): config is Extract<RedisConfig, { client: unknown }> {
  return 'client' in config;
}

export function isConnectionStringConfig(config: RedisConfig): config is RedisConfig & { connectionString: string } {
  return 'connectionString' in config;
}
