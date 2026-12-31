import { describe, expect, it } from 'vitest';
import {
  parseJsonField,
  parseJsonOrTextField,
  parseObjectField,
  parseToolMocksField,
  parseTrajectoryField,
} from '../item-fields';

describe('parseJsonField', () => {
  describe('when the field is blank', () => {
    it('gives no value, or says it is required when it is', () => {
      expect(parseJsonField('groundTruth', '  ', 'Ground Truth')).toEqual({ value: undefined });
      expect(parseJsonField('input', '', 'Input', { required: true })).toEqual({
        error: { field: 'input', message: 'Input is required' },
      });
    });
  });

  describe('when the field holds JSON', () => {
    it('gives the parsed value', () => {
      expect(parseJsonField('input', '{"q":1}', 'Input')).toEqual({ value: { q: 1 } });
    });
  });

  describe('when the field is not JSON', () => {
    it('says it must be valid JSON', () => {
      expect(parseJsonField('input', '{oops', 'Input')).toEqual({
        error: { field: 'input', message: 'Input must be valid JSON' },
      });
    });
  });
});

describe('parseJsonOrTextField', () => {
  it('sends JSON as its value and any other text as a string', () => {
    expect(parseJsonOrTextField('input', '[1,2]', 'Input')).toEqual({ value: [1, 2] });
    expect(parseJsonOrTextField('input', 'hello there', 'Input')).toEqual({ value: 'hello there' });
  });
});

describe('parseObjectField', () => {
  it('takes a JSON object and refuses anything else', () => {
    expect(parseObjectField('requestContext', '{"locale":"en"}', 'Request context')).toEqual({
      value: { locale: 'en' },
    });
    expect(parseObjectField('requestContext', '[1]', 'Request context')).toEqual({
      error: { field: 'requestContext', message: 'Request context must be a JSON object' },
    });
  });
});

describe('parseToolMocksField', () => {
  it('takes a JSON array of mocks', () => {
    expect(parseToolMocksField('[{"toolName":"search","args":{},"output":1}]')).toEqual({
      value: [{ toolName: 'search', args: {}, output: 1 }],
    });
  });

  it('explains what is wrong with anything else', () => {
    expect(parseToolMocksField('{x')).toEqual({
      error: { field: 'toolMocks', message: 'Tool mocks must be valid JSON' },
    });
    expect(parseToolMocksField('{}')).toEqual({
      error: { field: 'toolMocks', message: 'Tool mocks must be a JSON array' },
    });
    expect(parseToolMocksField('[{"args":{}}]')).toEqual({
      error: { field: 'toolMocks', message: 'Each tool mock needs a "toolName" string' },
    });
  });

  it('takes a mock whose output is null, or which ignores its args', () => {
    expect(parseToolMocksField('[{"toolName":"search","args":{},"output":null,"matchArgs":"ignore"}]')).toEqual({
      value: [{ toolName: 'search', args: {}, output: null, matchArgs: 'ignore' }],
    });
  });

  it('refuses a mock that breaks the API contract, before it is sent', () => {
    const contract = {
      error: {
        field: 'toolMocks',
        message:
          'Each tool mock needs a "toolName" string, an "args" object and an "output", with "matchArgs" set to "strict" or "ignore" if given',
      },
    };
    expect(parseToolMocksField('[{"toolName":"lookup","output":1}]')).toEqual(contract);
    expect(parseToolMocksField('[{"toolName":"lookup","args":[],"output":1}]')).toEqual(contract);
    expect(parseToolMocksField('[{"toolName":"lookup","args":{}}]')).toEqual(contract);
    expect(parseToolMocksField('[{"toolName":"lookup","args":{},"output":1,"matchArgs":"other"}]')).toEqual(contract);
  });
});

describe('parseTrajectoryField', () => {
  it('takes an expected trajectory and refuses anything else', () => {
    expect(parseTrajectoryField('{"ordering":"strict","steps":[]}')).toEqual({
      value: { ordering: 'strict', steps: [] },
    });
    expect(parseTrajectoryField('{"ordering":"sideways"}')).toEqual({
      error: { field: 'expectedTrajectory', message: 'Expected trajectory must be a valid trajectory' },
    });
  });
});
