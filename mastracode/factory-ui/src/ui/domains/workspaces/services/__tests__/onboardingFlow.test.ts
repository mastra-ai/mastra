import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  hasResumableFactoryOnboarding,
  onboardingCreateReadiness,
  ONBOARDING_LINKED_REPOSITORY_KEY,
  ONBOARDING_STEP_KEY,
  persistOnboardingDraft,
  persistOnboardingFactory,
  persistOnboardingStep,
  readOnboardingDraft,
  readOnboardingStep,
  readOnboardingLinkedRepositories,
  resolveGatewayModelId,
} from '../onboardingFlow';
import type { OnboardingDraft } from '../onboardingFlow';

class MemoryStorage implements Storage {
  readonly values = new Map<string, string>();

  get length() {
    return this.values.size;
  }

  clear() {
    this.values.clear();
  }

  getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  key(index: number) {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string) {
    this.values.delete(key);
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: new MemoryStorage() });
  vi.restoreAllMocks();
});

describe('Factory onboarding flow', () => {
  it('ignores a corrupt repository link marker', () => {
    sessionStorage.setItem(ONBOARDING_LINKED_REPOSITORY_KEY, 'link-original');
    expect(readOnboardingLinkedRepositories()).toEqual([]);
  });

  it('keeps the flow going when session storage refuses writes', () => {
    vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('quota exceeded', 'QuotaExceededError');
    });
    expect(() => persistOnboardingStep('vcs')).not.toThrow();
    expect(readOnboardingStep()).toBeUndefined();
  });

  it('round-trips the open Model section', () => {
    persistOnboardingStep('model');

    expect(readOnboardingStep()).toBe('model');
  });

  it('resumes an old wizard step for its pending Factory but opens no stored section', () => {
    persistOnboardingStep('model');
    persistOnboardingFactory('factory-1');
    sessionStorage.setItem(ONBOARDING_STEP_KEY, 'review');

    expect(readOnboardingStep()).toBeUndefined();
    expect(hasResumableFactoryOnboarding([{ id: 'factory-1' }])).toBe(true);
  });

  it('counts a connected provider without a model as missing for Create', () => {
    const readiness = onboardingCreateReadiness({
      repository: {
        id: 1,
        fullName: 'octo/hello',
        name: 'hello',
        owner: 'octo',
        defaultBranch: 'main',
        private: false,
        installationId: 7,
        installationStorageId: 'inst-7',
      },
      modelScope: 'hybrid',
      model: { providerId: 'openai', method: 'api_key', modelId: '' },
      personal: { providerId: 'anthropic', method: 'oauth', modelId: 'anthropic/claude-opus-5.5' },
    });

    expect(readiness).toEqual({ ready: false, missing: ['model'] });
  });

  it('keeps a connected personal provider without a model across reads', () => {
    const draft: OnboardingDraft = {
      modelScope: 'hybrid',
      personal: { providerId: 'anthropic', method: 'oauth', modelId: '' },
    };
    persistOnboardingDraft(draft);
    expect(readOnboardingDraft()).toEqual(draft);
  });

  it('keeps the code-host sync choice the Work step stored', () => {
    persistOnboardingDraft({ modelScope: 'factory', codeHostSync: false });

    expect(readOnboardingDraft()).toEqual({ modelScope: 'factory', codeHostSync: false });
  });

  it('keeps a custom factory name across draft reads', () => {
    persistOnboardingDraft({ modelScope: 'factory', name: 'Platform Core' });

    expect(readOnboardingDraft()).toEqual({ modelScope: 'factory', name: 'Platform Core' });
  });

  it('resumes the open Model section for its pending Factory', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    persistOnboardingStep('model');
    persistOnboardingFactory('factory-1');

    expect(hasResumableFactoryOnboarding([{ id: 'factory-1' }])).toBe(true);
    expect(hasResumableFactoryOnboarding([{ id: 'factory-2' }])).toBe(false);
  });
});

describe('resolveGatewayModelId', () => {
  const models = [
    { id: 'openai/gpt-5.6-sol', provider: 'openai' },
    { id: 'mastra/anthropic/claude-sonnet-4.6', provider: 'mastra' },
    { id: 'mastra/anthropic/claude-opus-5.5', provider: 'mastra' },
  ];

  it('keeps the model the account showed while the gateway offers it', () => {
    expect(resolveGatewayModelId(models, 'mastra', 'mastra/anthropic/claude-opus-5.5')).toBe(
      'mastra/anthropic/claude-opus-5.5',
    );
  });

  it("falls back to the first gateway model, never another provider's", () => {
    expect(resolveGatewayModelId(models, 'mastra', 'mastra/retired')).toBe('mastra/anthropic/claude-sonnet-4.6');
    expect(resolveGatewayModelId(models, 'mastra', 'openai/gpt-5.6-sol')).toBe('mastra/anthropic/claude-sonnet-4.6');
  });

  it('finds nothing when the gateway offers no models', () => {
    expect(resolveGatewayModelId(models.slice(0, 1), 'mastra', 'mastra/anthropic/claude-opus-5.5')).toBeUndefined();
  });
});
