import { describe, expect, it } from 'vitest';

import { alignStoredAgentModelList } from './index';

const model = (name: string) => ({ provider: 'openai', name });
const on = (modelId: string) => ({ id: modelId, provider: 'openai', modelId, enabled: true, maxRetries: 2 });
const off = (modelId: string) => ({ ...on(modelId), enabled: false });

describe('alignStoredAgentModelList', () => {
  const saved = { model: model('a'), modelList: [on('a'), on('b')] };

  describe('when the save changes the model', () => {
    it.each([
      ['moves it to the front of the saved list', { model: model('b') }, [on('b'), on('a')]],
      [
        'moves it to the front of the list it is sent with',
        { model: model('b'), modelList: [on('a'), on('b')] },
        [on('b'), on('a')],
      ],
      ['turns its entry on', { model: model('b'), modelList: [on('a'), off('b')] }, [on('b'), on('a')]],
      [
        'wins over a list that starts with another model',
        { model: model('b'), modelList: [on('c')] },
        [{ ...on('b'), id: expect.any(String) }, on('c')],
      ],
      [
        'adds it when the list does not have it',
        { model: model('c') },
        [{ ...on('c'), id: expect.any(String) }, on('a'), on('b')],
      ],
    ])('%s', (_, update, modelList) => {
      expect(alignStoredAgentModelList(update, saved)).toEqual({ model: update.model, modelList });
    });
  });

  describe('when the save changes the first enabled entry of the list', () => {
    it.each([
      ['a reorder', [on('b'), on('a')]],
      ['the first entry turned off', [off('a'), on('b')]],
      ['the first entry removed', [on('b')]],
    ])('makes that entry the model after %s', (_, modelList) => {
      expect(alignStoredAgentModelList({ modelList }, saved)).toEqual({ model: model('b'), modelList });
      expect(alignStoredAgentModelList({ model: model('a'), modelList }, saved)).toEqual({
        model: model('b'),
        modelList,
      });
    });

    it('keeps the other settings of the model', () => {
      const update = { modelList: [on('b')] };
      const withTemperature = { ...saved, model: { ...model('a'), temperature: 0.2 } };

      expect(alignStoredAgentModelList(update, withTemperature).model).toEqual({ ...model('b'), temperature: 0.2 });
    });
  });

  it.each([
    ['the save changes neither', { model: model('a'), modelList: [on('a'), on('b')] }, saved],
    ['the save sends neither', {}, saved],
    ['the save clears the list', { model: model('b'), modelList: [] }, saved],
    ['every entry is turned off', { modelList: [off('a'), off('b')] }, saved],
    ['the agent has no list', { model: model('b') }, { model: model('a') }],
    ['the model is conditional', { modelList: [on('b')] }, { ...saved, model: [{ value: model('a') }] }],
    [
      'an older save left the two apart and this one changes neither',
      { model: model('c'), modelList: saved.modelList },
      { ...saved, model: model('c') },
    ],
  ])('leaves the save as sent when %s', (_, update, savedDraft) => {
    expect(alignStoredAgentModelList(update, savedDraft)).toEqual(update);
  });
});
