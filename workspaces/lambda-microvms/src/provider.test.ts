import { describe, expect, it } from 'vitest';
import { lambdaMicrovmSandboxProvider } from './provider';
import { LambdaMicrovmSandbox } from './sandbox';

describe('lambdaMicrovmSandboxProvider', () => {
  it('describes the Lambda MicroVMs sandbox provider', () => {
    expect(lambdaMicrovmSandboxProvider.id).toBe('lambda-microvms');
    expect(lambdaMicrovmSandboxProvider.name).toBe('AWS Lambda MicroVMs Sandbox');
    expect(lambdaMicrovmSandboxProvider.configSchema?.required).toEqual(['image']);
    expect(lambdaMicrovmSandboxProvider.configSchema?.properties).toMatchObject({
      image: { type: 'string' },
      // Whole seconds, as the sandbox requires: the schema refuses 1.5 before construction would.
      maximumDurationInSeconds: { type: 'integer', default: 28_800, minimum: 1, maximum: 28_800 },
      idlePolicy: {
        type: 'object',
        properties: {
          maxIdleDurationSeconds: { type: 'integer', default: 300, minimum: 60, maximum: 28_800 },
          suspendedDurationSeconds: { type: 'integer', minimum: 0, maximum: 28_800 },
          autoResumeEnabled: { default: false },
        },
      },
    });
  });

  it('creates a LambdaMicrovmSandbox from serializable config, without calling AWS', async () => {
    const sandbox = await lambdaMicrovmSandboxProvider.createSandbox({
      id: 'my-sandbox',
      image: 'arn:aws:lambda:us-east-1:111122223333:microvm-image:my-image',
      region: 'us-east-1',
      maximumDurationInSeconds: 3600,
      workingDirectory: '/workspace',
      idlePolicy: { maxIdleDurationSeconds: 120 },
    });
    expect(sandbox).toBeInstanceOf(LambdaMicrovmSandbox);
    expect(sandbox.id).toBe('my-sandbox');
    expect((sandbox as LambdaMicrovmSandbox).maximumDurationInSeconds).toBe(3600);
    expect((sandbox as LambdaMicrovmSandbox).idlePolicy).toEqual({
      maxIdleDurationSeconds: 120,
      suspendedDurationSeconds: 3600,
      autoResumeEnabled: false,
    });
    expect(sandbox.status).toBe('pending');
  });

  it('refuses a lifetime outside what Lambda MicroVMs allows', () => {
    expect(() => lambdaMicrovmSandboxProvider.createSandbox({ image: 'img', maximumDurationInSeconds: 0 })).toThrow(
      RangeError,
    );
  });
});
