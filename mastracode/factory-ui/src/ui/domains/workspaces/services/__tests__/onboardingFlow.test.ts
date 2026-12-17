import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { GithubRepo } from '../github';
import {
  defaultFactoryName,
  hasResumableFactoryOnboarding,
  ONBOARDING_DRAFT_KEY,
  onboardingCreateReadiness,
  ONBOARDING_LINKED_REPOSITORY_KEY,
  ONBOARDING_STEP_KEY,
  persistOnboardingDraft,
  persistOnboardingFactory,
  persistOnboardingStep,
  readOnboardingDraft,
  readOnboardingStep,
  readOnboardingLinkedRepositories,
} from '../onboardingFlow';
import type { OnboardingDraft } from '../onboardingFlow';

const hello: GithubRepo = {
  id: 1,
  fullName: 'octo/hello',
  name: 'hello',
  owner: 'octo',
  defaultBranch: 'main',
  private: false,
  installationId: 7,
  installationStorageId: 'inst-7',
};
const web: GithubRepo = { ...hello, id: 2, fullName: 'octo/web-app', name: 'web-app' };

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
      repositories: [hello],
      modelScope: 'hybrid',
      model: { providerId: 'openai', method: 'api_key', modelId: '' },
      personal: { providerId: 'anthropic', method: 'oauth', modelId: 'anthropic/claude-opus-5.5' },
    });

    expect(readiness).toEqual({ ready: false, missing: ['model'] });
  });

  it('asks for at least one repository before Create', () => {
    const readiness = onboardingCreateReadiness({
      repositories: [],
      modelScope: 'factory',
      model: { providerId: 'openai', method: 'api_key', modelId: 'openai/gpt-5.6-sol' },
    });

    expect(readiness).toEqual({ ready: false, missing: ['repositories'] });
  });

  it('keeps every selected repository, in pick order, across draft reads', () => {
    persistOnboardingDraft({ repositories: [web, hello] });

    expect(readOnboardingDraft()).toEqual({ repositories: [web, hello] });
  });

  it('reads a draft stored with a single repository as a one-repository selection', () => {
    sessionStorage.setItem(ONBOARDING_DRAFT_KEY, JSON.stringify({ repository: hello, workConfirmed: true }));

    expect(readOnboardingDraft()).toEqual({ repositories: [hello], workConfirmed: true });
  });

  it('suggests a factory name that fits the whole selection', () => {
    expect(defaultFactoryName([])).toBeUndefined();
    expect(defaultFactoryName([hello])).toBe('hello');
    expect(defaultFactoryName([hello, web])).toBe('octo');
    expect(defaultFactoryName([hello, { ...web, owner: 'acme', fullName: 'acme/web-app' }])).toBe('hello');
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
