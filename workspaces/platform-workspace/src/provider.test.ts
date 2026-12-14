import { describe, expect, it } from 'vitest';
import { platformSandboxProvider } from './provider.js';

describe('platformSandboxProvider', () => {
  it('keeps template builders on the programmatic PlatformSandbox API', () => {
    const schema = platformSandboxProvider.configSchema!;
    const properties = schema.properties as Record<string, Record<string, unknown>>;

    expect(properties).not.toHaveProperty('sandboxProvider');
    expect(properties).not.toHaveProperty('template');
  });
});
