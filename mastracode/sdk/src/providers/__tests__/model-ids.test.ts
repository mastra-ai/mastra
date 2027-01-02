import { describe, expect, it } from 'vitest';
import { getCatalogThinkingLevels } from '../../thinking-catalog.js';
import {
  getCredentialProviderId,
  normalizeLegacyModelId,
  parseCodexModelSelection,
  withCodexFastModels,
} from '../model-ids.js';

describe('parseCodexModelSelection', () => {
  it.each(['openai/gpt-6.1-sol', 'openai/gpt-6-luna', 'openai/gpt-6.2-sol', 'mastra/openai/gpt-6.2-astra'])(
    'keeps the canonical model %s',
    modelId => {
      expect(parseCodexModelSelection(`${modelId}:fast`)).toEqual({ modelId, codexServiceTier: 'fast' });
      expect(getCatalogThinkingLevels(`${modelId}:fast`)).toEqual(getCatalogThinkingLevels(modelId));
    },
  );

  it.each([
    'openrouter/openai/gpt-6.2-sol:fast',
    'anthropic/claude:fast',
    'openai/gpt-6.2-sol:FAST',
    'openai-proxy/gpt-6.2-sol:fast',
    'acme/local:fast',
  ])('does not reserve the suffix for %s', modelId => expect(parseCodexModelSelection(modelId)).toEqual({ modelId }));

  it.each(['openai/gpt-6.3-astra', 'openai/gpt-5.6-luna'])(
    'requests Fast on %s when selected with the suffix',
    modelId => expect(parseCodexModelSelection(`${modelId}:fast`)).toEqual({ modelId, codexServiceTier: 'fast' }),
  );

  it.each([
    'openai/gpt-5.3',
    'openai/gpt-5.4',
    'openai/gpt-5.4-mini',
    'openai/gpt-5.5',
    'openai/gpt-5.6',
    'openai/gpt-5.6-sol',
    'openai/gpt-5.6-terra',
    'mastra/openai/gpt-4.1',
  ])('resolves a saved or typed %s:fast to the plain model without requesting Fast', modelId =>
    expect(parseCodexModelSelection(`${modelId}:fast`)).toEqual({ modelId }),
  );
});

describe('parseCodexModelSelection Ultrafast', () => {
  it.each(['openai/gpt-6.2-sol', 'mastra/openai/gpt-6.2-sol'])(
    'keeps the canonical model for %s:ultrafast',
    modelId => {
      expect(parseCodexModelSelection(`${modelId}:ultrafast`)).toEqual({ modelId, codexServiceTier: 'ultrafast' });
      expect(getCatalogThinkingLevels(`${modelId}:ultrafast`)).toEqual(getCatalogThinkingLevels(modelId));
    },
  );

  it.each([
    'openrouter/openai/gpt-6.2-sol:ultrafast',
    'anthropic/claude:ultrafast',
    'openai/gpt-6.2-sol:ULTRAFAST',
    'openai-proxy/gpt-6.2-sol:ultrafast',
    'acme/local:ultrafast',
  ])('does not reserve the suffix for %s', modelId => expect(parseCodexModelSelection(modelId)).toEqual({ modelId }));

  it('reads the tier from the account catalog, not a model list, so any OpenAI model name parses', () => {
    expect(parseCodexModelSelection('openai/gpt-7-new:ultrafast')).toEqual({
      modelId: 'openai/gpt-7-new',
      codexServiceTier: 'ultrafast',
    });
  });
});

describe('withCodexFastModels', () => {
  const model = (id: string, hasApiKey = true) => {
    const [provider, modelName] = id.split('/') as [string, string];
    return { id, provider, modelName, hasApiKey };
  };

  it('lists a Fast entry right after each connected OpenAI model that supports it', () => {
    const models = [model('anthropic/claude-fable-5'), model('openai/gpt-6.2-sol'), model('openai/gpt-5.3')];

    expect(withCodexFastModels(models, { codexOAuth: true }).map(m => m.id)).toEqual([
      'anthropic/claude-fable-5',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
      'openai/gpt-5.3',
    ]);
    expect(withCodexFastModels(models, { codexOAuth: true })[2]).toEqual({
      ...model('openai/gpt-6.2-sol'),
      id: 'openai/gpt-6.2-sol:fast',
      modelName: 'gpt-6.2-sol:fast',
    });
  });

  it('refreshes Fast entries when the model list changes', () => {
    const models = [
      'gpt-6.3-astra',
      'gpt-5.6-luna',
      'gpt-5.6',
      'gpt-5.6:fast',
      'gpt-5.6-sol',
      'gpt-5.5',
      'gpt-5.4',
    ].map(name => model(`openai/${name}`));
    expect(withCodexFastModels(models, { codexOAuth: true }).map(m => m.id)).toEqual([
      'openai/gpt-6.3-astra',
      'openai/gpt-6.3-astra:fast',
      'openai/gpt-5.6-luna',
      'openai/gpt-5.6-luna:fast',
      'openai/gpt-5.6',
      'openai/gpt-5.6-sol',
      'openai/gpt-5.5',
      'openai/gpt-5.4',
    ]);
  });

  it('lists no Fast entries without Codex sign-in, where Fast has no effect', () => {
    const models = [model('openai/gpt-6.2-sol'), model('openai/gpt-6.2-sol:fast')];

    expect(withCodexFastModels(models, { codexOAuth: false }).map(m => m.id)).toEqual(['openai/gpt-6.2-sol']);
  });

  it('skips models that are not connected and never lists a Fast entry twice', () => {
    const models = [model('openai/gpt-6.1-sol', false), model('openai/gpt-6.2-sol'), model('openai/gpt-6.2-sol:fast')];

    expect(withCodexFastModels(models, { codexOAuth: true }).map(m => m.id)).toEqual([
      'openai/gpt-6.1-sol',
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
    ]);
  });
});

describe('withCodexFastModels Ultrafast rows', () => {
  const model = (id: string, hasApiKey = true) => {
    const [provider, modelName] = id.split('/') as [string, string];
    return { id, provider, modelName, hasApiKey };
  };
  const advertised = new Set(['gpt-6.2-sol']);

  it('lists an Ultrafast entry right after the Fast entry of each model the account advertises it for', () => {
    const models = [model('openai/gpt-6.2-sol'), model('openai/gpt-6.2-astra'), model('anthropic/claude-fable-5')];

    const listed = withCodexFastModels(models, { codexOAuth: true, ultrafastModels: advertised });

    expect(listed.map(m => m.id)).toEqual([
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
      'openai/gpt-6.2-sol:ultrafast',
      'openai/gpt-6.2-astra',
      'openai/gpt-6.2-astra:fast',
      'anthropic/claude-fable-5',
    ]);
    expect(listed[2]).toEqual({
      ...model('openai/gpt-6.2-sol'),
      id: 'openai/gpt-6.2-sol:ultrafast',
      modelName: 'gpt-6.2-sol:ultrafast',
    });
  });

  it('lists an Ultrafast entry for an advertised model that has no Fast entry', () => {
    expect(
      withCodexFastModels([model('openai/gpt-7-new')], {
        codexOAuth: true,
        ultrafastModels: new Set(['gpt-7-new']),
      }).map(m => m.id),
    ).toEqual(['openai/gpt-7-new', 'openai/gpt-7-new:ultrafast']);
  });

  it('lists no Ultrafast entries when the catalog could not be read, or without Codex sign-in, or for unconnected models', () => {
    const models = [model('openai/gpt-6.2-sol'), model('openai/gpt-6.2-sol:ultrafast')];

    expect(withCodexFastModels(models, { codexOAuth: true }).map(m => m.id)).toEqual([
      'openai/gpt-6.2-sol',
      'openai/gpt-6.2-sol:fast',
    ]);
    expect(withCodexFastModels(models, { codexOAuth: false, ultrafastModels: advertised }).map(m => m.id)).toEqual([
      'openai/gpt-6.2-sol',
    ]);
    expect(
      withCodexFastModels([model('openai/gpt-6.2-sol', false)], { codexOAuth: true, ultrafastModels: advertised }).map(
        m => m.id,
      ),
    ).toEqual(['openai/gpt-6.2-sol']);
  });
});

describe('normalizeLegacyModelId', () => {
  it.each([
    ['mastracode/kimi-for-coding/k3', 'kimi-code-plan-cn/k3'],
    ['kimi-for-coding/kimi-for-coding-highspeed', 'kimi-code-plan-cn/kimi-for-coding-highspeed'],
    ['mastracode/github-copilot/gpt-4.1', 'github-copilot/gpt-4.1'],
    ['mastracode/amazon-bedrock/anthropic.claude-sonnet-4', 'amazon-bedrock/anthropic.claude-sonnet-4'],
  ])('maps the saved id %s to %s', (saved, current) => {
    expect(normalizeLegacyModelId(saved)).toBe(current);
  });

  it.each([
    'kimi-code-plan-cn/k3',
    'kimi-code-plan-global/k3',
    'github-copilot/gpt-4.1',
    'mastracode/acme-models/reasoner-v1',
    'mastra/anthropic/claude-sonnet-4-5',
    'openrouter/moonshotai/kimi-k2',
    'kimi-for-coding',
  ])('leaves %s unchanged', modelId => {
    expect(normalizeLegacyModelId(modelId)).toBe(modelId);
  });
});

describe('getCredentialProviderId', () => {
  it('authenticates the models.dev Kimi provider with the Kimi For Coding login', () => {
    expect(getCredentialProviderId('kimi-code-plan-cn')).toBe('kimi-for-coding');
    expect(getCredentialProviderId('kimi-code-plan-global')).toBe('kimi-code-plan-global');
    expect(getCredentialProviderId('openai')).toBe('openai-codex');
    expect(getCredentialProviderId('github-copilot')).toBe('github-copilot');
  });
});
