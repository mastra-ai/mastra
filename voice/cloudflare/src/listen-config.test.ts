import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Cloudflare Workers AI is a paid API. Mock the SDK at the call boundary so the
// voice class, constructor defaults, and listen() resolution all run for real.
const { aiRun } = vi.hoisted(() => ({
  aiRun: vi.fn(async () => ({ text: 'ok' })),
}));

vi.mock('cloudflare', () => ({
  default: class Cloudflare {
    ai = { run: aiRun };
  },
}));

// Defaults are captured from the environment when the module loads.
delete process.env.CLOUDFLARE_ACCOUNT_ID;
delete process.env.CLOUDFLARE_AI_API_KEY;

const { CloudflareVoice } = await import('./index');

const CONSTRUCTOR_MODEL = '@cf/openai/whisper-tiny-en' as const;
const DEFAULT_MODEL = '@cf/openai/whisper-large-v3-turbo';

function audio() {
  return Readable.from([Buffer.from('a')]);
}

function binding() {
  return {
    run: vi.fn(async () => ({ text: 'from-binding' })),
  };
}

describe('CloudflareVoice.listen constructor configuration (#33074)', () => {
  const originalAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;

  beforeEach(() => {
    aiRun.mockClear();
    aiRun.mockResolvedValue({ text: 'from-rest' });
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  });

  afterEach(() => {
    if (originalAccountId === undefined) {
      delete process.env.CLOUDFLARE_ACCOUNT_ID;
    } else {
      process.env.CLOUDFLARE_ACCOUNT_ID = originalAccountId;
    }
  });

  // Technical: listen() used options?.model || hardcoded default and never read
  // the listeningModel stored by the constructor. Binding and REST share that path. (#33074)
  it('transcribes with the model and account id passed to the constructor', async () => {
    const workers = binding();
    const bound = new CloudflareVoice({
      listeningModel: { model: CONSTRUCTOR_MODEL, account_id: 'acct-ctor' },
      binding: workers as never,
    });

    await expect(bound.listen(audio())).resolves.toBe('from-binding');
    expect(workers.run).toHaveBeenCalledWith(CONSTRUCTOR_MODEL, expect.objectContaining({ audio: expect.any(String) }));

    const rest = new CloudflareVoice({
      listeningModel: { model: CONSTRUCTOR_MODEL, account_id: 'acct-ctor', apiKey: 'test-key' },
    });

    await expect(rest.listen(audio())).resolves.toBe('from-rest');
    expect(aiRun).toHaveBeenCalledWith(
      CONSTRUCTOR_MODEL,
      expect.objectContaining({ account_id: 'acct-ctor', audio: expect.any(String) }),
    );
  });

  it('lets a listen() call override the constructor model and account id', async () => {
    const workers = binding();
    const bound = new CloudflareVoice({
      listeningModel: { model: CONSTRUCTOR_MODEL, account_id: 'acct-ctor' },
      binding: workers as never,
    });

    await bound.listen(audio(), { model: '@cf/openai/whisper' });
    expect(workers.run).toHaveBeenCalledWith('@cf/openai/whisper', expect.any(Object));

    const rest = new CloudflareVoice({
      listeningModel: { model: CONSTRUCTOR_MODEL, account_id: 'acct-ctor', apiKey: 'test-key' },
    });

    await rest.listen(audio(), { model: '@cf/openai/whisper', account_id: 'acct-call' });
    expect(aiRun).toHaveBeenCalledWith('@cf/openai/whisper', expect.objectContaining({ account_id: 'acct-call' }));
  });

  it('keeps the published defaults when the constructor omits model and account id', async () => {
    const workers = binding();
    const bound = new CloudflareVoice({ binding: workers as never });

    await bound.listen(audio());
    expect(workers.run).toHaveBeenCalledWith(DEFAULT_MODEL, expect.any(Object));
  });

  it('rejects a REST listen() with no account id instead of calling Cloudflare', async () => {
    const rest = new CloudflareVoice({ listeningModel: { apiKey: 'test-key' } });

    await expect(rest.listen(audio())).rejects.toThrow('Cloudflare account ID is required');
    expect(aiRun).not.toHaveBeenCalled();
  });

  it('uses CLOUDFLARE_ACCOUNT_ID when neither the constructor nor listen() sets an account id', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-env';
    vi.resetModules();
    const { CloudflareVoice: VoiceWithEnv } = await import('./index');

    const rest = new VoiceWithEnv({ listeningModel: { apiKey: 'test-key' } });
    await rest.listen(audio());

    expect(aiRun).toHaveBeenCalledWith(DEFAULT_MODEL, expect.objectContaining({ account_id: 'acct-env' }));
  });
});
