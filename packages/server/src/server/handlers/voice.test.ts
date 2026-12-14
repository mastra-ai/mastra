import { Readable } from 'node:stream';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_RESOURCE_ID_KEY } from '@mastra/core/request-context';
import type { MastraVoice } from '@mastra/core/voice';
import { CompositeVoice } from '@mastra/core/voice';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createTestServerContext } from './test-utils';
import {
  GET_LISTENER_ROUTE,
  GET_SPEAKERS_ROUTE,
  GENERATE_SPEECH_DEPRECATED_ROUTE,
  GENERATE_SPEECH_ROUTE,
  TRANSCRIBE_SPEECH_ROUTE,
} from './voice';

// Stub only CompositeVoice's methods (they resolve to undefined). Automocking the whole module would also
// replace the default voice that Agent builds internally when core is loaded from source.
vi.mock('@mastra/core/voice', async importOriginal => {
  const actual = await importOriginal<typeof import('@mastra/core/voice')>();
  class CompositeVoice extends actual.CompositeVoice {}
  for (const key of Object.getOwnPropertyNames(actual.CompositeVoice.prototype)) {
    const descriptor = Object.getOwnPropertyDescriptor(actual.CompositeVoice.prototype, key);
    if (key !== 'constructor' && typeof descriptor?.value === 'function') {
      Object.defineProperty(CompositeVoice.prototype, key, { ...descriptor, value: vi.fn() });
    }
  }
  return { ...actual, CompositeVoice };
});

function createAgentWithVoice({
  name,
  model,
  voice,
  instructions,
}: {
  name?: string;
  model?: string;
  voice?: MastraVoice;
  instructions?: string | (() => string);
} = {}) {
  return new Agent({
    id: name ?? 'test-agent',
    name: name ?? 'test-agent',
    instructions: instructions ?? 'You are a helpful assistant',
    model: model ?? ('openai' as any),
    voice,
  });
}

describe('Voice Handlers', () => {
  const mockVoice = new CompositeVoice({});

  const mockAgent = createAgentWithVoice({ voice: mockVoice });

  let mastra: Mastra;

  beforeEach(() => {
    vi.clearAllMocks();
    mastra = new Mastra({
      logger: false,
      agents: {
        'test-agent': mockAgent,
      },
    });
  });

  describe('getListenerHandler', () => {
    it('discovers transcription for a stored agent only when the caller can read it (#32979)', async () => {
      const voice = new CompositeVoice({});
      vi.mocked(voice.getListener).mockResolvedValue({ enabled: true });
      const agent = createAgentWithVoice({ name: 'stored-listener', voice });
      agent.__setRawConfig({ authorId: 'owner', visibility: 'private' });
      // Resolve through the editor without registering the agent in Mastra's code registry.
      vi.spyOn(mastra, 'getEditor').mockReturnValue({
        agent: { getById: async (id: string) => (id === agent.id ? agent : null) },
      } as ReturnType<Mastra['getEditor']>);

      const context = { ...createTestServerContext({ mastra }), agentId: agent.id };
      context.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'other-user');
      await expect(GET_LISTENER_ROUTE.handler(context)).rejects.toMatchObject({ status: 404 });

      context.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'owner');
      await expect(GET_LISTENER_ROUTE.handler(context)).resolves.toEqual({ enabled: true });
    });
  });

  describe('getSpeakersHandler', () => {
    it('should throw error when agentId is not provided', async () => {
      await expect(
        GET_SPEAKERS_ROUTE.handler({ ...createTestServerContext({ mastra }), agentId: undefined as any }),
      ).rejects.toThrow('Agent ID is required');
    });

    it('should throw error when agent is not found', async () => {
      await expect(
        GET_SPEAKERS_ROUTE.handler({ ...createTestServerContext({ mastra }), agentId: 'non-existent' as any }),
      ).rejects.toThrow('Agent with id non-existent not found');
    });

    it('should return empty array when agent does not have voice capabilities', async () => {
      const agentWithoutVoice = createAgentWithVoice();
      const result = await GET_SPEAKERS_ROUTE.handler({
        ...createTestServerContext({
          mastra: new Mastra({ logger: false, agents: { 'test-agent': agentWithoutVoice } }),
        }),
        agentId: 'test-agent',
      });
      expect(result).toEqual([]);
    });

    it('should get speakers successfully', async () => {
      const mockSpeakers = [{ voiceId: '1', name: 'Speaker 1' }];
      const agent = createAgentWithVoice({ voice: new CompositeVoice({}) });

      vi.spyOn(agent, 'getVoice').mockReturnValue({
        getSpeakers: vi.fn().mockResolvedValue(mockSpeakers),
      } as any);

      const result = await GET_SPEAKERS_ROUTE.handler({
        ...createTestServerContext({ mastra: new Mastra({ logger: false, agents: { 'test-agent': agent } }) }),
        agentId: 'test-agent',
      });

      expect(result).toEqual(mockSpeakers);
    });
  });

  describe('generateSpeechHandler', () => {
    it('should throw error when agentId is not provided', async () => {
      await expect(
        GENERATE_SPEECH_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          text: 'test',
          speakerId: '1',
          agentId: undefined as any,
        }),
      ).rejects.toThrow('Agent ID is required');
    });

    it('should throw error when text or speakerId is not provided', async () => {
      await expect(
        GENERATE_SPEECH_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'test-agent',
          text: 'test',
        }),
      ).rejects.toThrow('Failed to generate speech');
    });

    it('should throw error when agent is not found', async () => {
      await expect(
        GENERATE_SPEECH_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'non-existent',
          text: 'test',
          speakerId: '1',
        }),
      ).rejects.toThrow('Agent with id non-existent not found');
    });

    it('should throw error when agent does not have voice capabilities', async () => {
      const agentWithoutVoice = createAgentWithVoice({ voice: undefined });

      await expect(
        GENERATE_SPEECH_ROUTE.handler({
          ...createTestServerContext({
            mastra: new Mastra({ logger: false, agents: { 'test-agent': agentWithoutVoice } }),
          }),
          agentId: 'test-agent',
          text: 'test',
          speakerId: '1',
        }),
      ).rejects.toThrow('No voice provider configured');
    });

    it('should throw error when speech generation fails', async () => {
      const mockSpeakers = [{ voiceId: '1', name: 'Speaker 1' }];
      const agent = createAgentWithVoice({
        voice: new CompositeVoice({
          speakProvider: { getSpeakers: () => Promise.resolve(mockSpeakers) } as any,
        }),
      });

      await expect(
        GENERATE_SPEECH_ROUTE.handler({
          ...createTestServerContext({ mastra: new Mastra({ logger: false, agents: { 'test-agent': agent } }) }),
          agentId: 'test-agent',
          text: 'test',
          speakerId: '1',
        }),
      ).rejects.toThrow('Failed to generate speech');
    });

    it('should generate speech successfully', async () => {
      const agent = createAgentWithVoice({ voice: new CompositeVoice({}) });

      vi.spyOn(agent, 'getVoice').mockReturnValue({
        speak: vi.fn().mockResolvedValue(Readable.from(Buffer.from('test audio data'))),
      } as any);

      const result = await GENERATE_SPEECH_ROUTE.handler({
        ...createTestServerContext({ mastra: new Mastra({ logger: false, agents: { 'test-agent': agent } }) }),
        agentId: 'test-agent',
        text: 'test',
        speakerId: '1',
      });

      const response = result as unknown as Response;
      expect(response).toBeInstanceOf(Response);
      expect(response.headers.get('Content-Type')).toBe('audio/mpeg');
    });

    describe('speaker and options forwarding', () => {
      async function callSpeak(route: typeof GENERATE_SPEECH_ROUTE, body: Record<string, unknown>) {
        const agent = createAgentWithVoice({ voice: new CompositeVoice({}) });
        const speak = vi.fn().mockResolvedValue(Readable.from(Buffer.from('audio')));
        vi.spyOn(agent, 'getVoice').mockReturnValue({ speak } as any);
        await route.handler({
          ...createTestServerContext({ mastra: new Mastra({ logger: false, agents: { 'test-agent': agent } }) }),
          agentId: 'test-agent',
          text: 'hello',
          ...body,
        } as any);
        return speak;
      }

      it('forwards options.speaker and other provider options', async () => {
        const speak = await callSpeak(GENERATE_SPEECH_ROUTE, { options: { speaker: 'nova', speed: 1.2 } });
        expect(speak).toHaveBeenCalledWith('hello', { speaker: 'nova', speed: 1.2 });
      });

      it('still supports the legacy top-level speakerId', async () => {
        const speak = await callSpeak(GENERATE_SPEECH_ROUTE, { speakerId: 'alloy' });
        expect(speak).toHaveBeenCalledWith('hello', { speaker: 'alloy' });
      });

      it('prefers options.speaker over speakerId', async () => {
        const speak = await callSpeak(GENERATE_SPEECH_ROUTE, { speakerId: 'alloy', options: { speaker: 'nova' } });
        expect(speak).toHaveBeenCalledWith('hello', { speaker: 'nova' });
      });

      it('forwards options on the deprecated speak route', async () => {
        const speak = await callSpeak(GENERATE_SPEECH_DEPRECATED_ROUTE, { options: { speaker: 'nova' } });
        expect(speak).toHaveBeenCalledWith('hello', { speaker: 'nova' });
      });

      it('accepts options in the request body schema', () => {
        const parsed = GENERATE_SPEECH_ROUTE.bodySchema!.parse({ text: 'hi', options: { speaker: 'nova' } });
        expect(parsed).toEqual({ text: 'hi', options: { speaker: 'nova' } });
      });

      it('keeps provider-specific options and rejects a non-string options.speaker', () => {
        const schema = GENERATE_SPEECH_ROUTE.bodySchema!;
        expect(schema.parse({ text: 'hi', options: { speaker: 'nova', speed: 1.2 } })).toEqual({
          text: 'hi',
          options: { speaker: 'nova', speed: 1.2 },
        });
        expect(schema.safeParse({ text: 'hi', speakerId: 'alloy', options: { speaker: 42 } }).success).toBe(false);
      });
    });

    it('should generate speech successfully with dynamic instructions', async () => {
      const agent = createAgentWithVoice({
        voice: new CompositeVoice({}),
        instructions: () => 'You are a dynamic assistant',
      });

      vi.spyOn(agent, 'getVoice').mockReturnValue({
        speak: vi.fn().mockResolvedValue(Readable.from(Buffer.from('test audio data'))),
      } as any);

      const result = await GENERATE_SPEECH_ROUTE.handler({
        ...createTestServerContext({ mastra: new Mastra({ logger: false, agents: { 'test-agent': agent } }) }),
        agentId: 'test-agent',
        text: 'test',
        speakerId: '1',
      });

      const response = result as unknown as Response;
      expect(response).toBeInstanceOf(Response);
      expect(response.headers.get('Content-Type')).toBe('audio/mpeg');
    });

    it('should convert a Node Readable stream to a Web ReadableStream response', async () => {
      const agent = createAgentWithVoice({ voice: new CompositeVoice({}) });

      vi.spyOn(agent, 'getVoice').mockReturnValue({
        speak: vi.fn().mockResolvedValue(Readable.from(Buffer.from('audio-bytes'))),
      } as any);

      const result = await GENERATE_SPEECH_ROUTE.handler({
        ...createTestServerContext({ mastra: new Mastra({ logger: false, agents: { 'test-agent': agent } }) }),
        agentId: 'test-agent',
        text: 'test',
        speakerId: '1',
      });

      const response = result as unknown as Response;
      expect(response).toBeInstanceOf(Response);
      expect(response.headers.get('Content-Type')).toBe('audio/mpeg');

      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(Buffer.from(bytes).toString()).toBe('audio-bytes');
    });

    it('should pass through an existing Web ReadableStream unchanged', async () => {
      const webStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
          controller.close();
        },
      });

      const agent = createAgentWithVoice({ voice: new CompositeVoice({}) });

      vi.spyOn(agent, 'getVoice').mockReturnValue({
        speak: vi.fn().mockResolvedValue(webStream),
      } as any);

      const result = await GENERATE_SPEECH_ROUTE.handler({
        ...createTestServerContext({ mastra: new Mastra({ logger: false, agents: { 'test-agent': agent } }) }),
        agentId: 'test-agent',
        text: 'test',
        speakerId: '1',
      });

      const response = result as unknown as Response;
      expect(response).toBeInstanceOf(Response);
      expect(response.headers.get('Content-Type')).toBe('audio/mpeg');
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(Array.from(bytes)).toEqual([1, 2, 3]);
    });

    it('should return a Response of raw audio bytes (audio/mpeg), not JSON-encoded chunks', async () => {
      const audioBytes = new Uint8Array([0xff, 0xf3, 0x00, 0x01]);
      const agent = createAgentWithVoice({ voice: new CompositeVoice({}) });

      vi.spyOn(agent, 'getVoice').mockReturnValue({
        speak: vi.fn().mockResolvedValue(Readable.from(Buffer.from(audioBytes))),
      } as any);

      const result = await GENERATE_SPEECH_ROUTE.handler({
        ...createTestServerContext({ mastra: new Mastra({ logger: false, agents: { 'test-agent': agent } }) }),
        agentId: 'test-agent',
        text: 'test',
        speakerId: '1',
      });

      const response = result as unknown as Response;
      expect(response).toBeInstanceOf(Response);
      expect(response.headers.get('Content-Type')).toBe('audio/mpeg');

      const bytes = new Uint8Array(await response.arrayBuffer());
      // Raw audio bytes pass through untouched...
      expect(Array.from(bytes)).toEqual([0xff, 0xf3, 0x00, 0x01]);
      // ...and are NOT JSON-encoded with a record separator.
      const asText = Buffer.from(bytes).toString('utf-8');
      expect(asText).not.toContain('\x1e');
      expect(asText).not.toContain('{"0":');
    });
  });

  describe('transcribeSpeechHandler', () => {
    it('should throw error when agentId is not provided', async () => {
      await expect(
        TRANSCRIBE_SPEECH_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: undefined as any,
          audio: Buffer.from('test'),
        }),
      ).rejects.toThrow('Agent ID is required');
    });

    it('should throw error when audio is not provided', async () => {
      await expect(
        TRANSCRIBE_SPEECH_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'test-agent',
          audio: undefined as any,
        }),
      ).rejects.toThrow('Audio data is required');
    });

    it('should throw error when agent is not found', async () => {
      await expect(
        TRANSCRIBE_SPEECH_ROUTE.handler({
          ...createTestServerContext({ mastra }),
          agentId: 'non-existent',
          audio: Buffer.from('test'),
        }),
      ).rejects.toThrow('Agent with id non-existent not found');
    });

    it('should throw error when agent does not have voice capabilities', async () => {
      const agentWithoutVoice = createAgentWithVoice({ voice: undefined });

      await expect(
        TRANSCRIBE_SPEECH_ROUTE.handler({
          ...createTestServerContext({
            mastra: new Mastra({ logger: false, agents: { 'test-agent': agentWithoutVoice } }),
          }),
          agentId: 'test-agent',
          audio: Buffer.from('test'),
        }),
      ).rejects.toThrow('No voice provider configured');
    });

    it('should transcribe speech successfully', async () => {
      const mockText = 'transcribed text';
      const mockListen = vi.fn().mockResolvedValue(mockText);

      vi.spyOn(mockAgent, 'getVoice').mockReturnValue({
        listen: mockListen,
      } as any);

      const result = await TRANSCRIBE_SPEECH_ROUTE.handler({
        ...createTestServerContext({ mastra }),
        agentId: 'test-agent',
        audio: Buffer.from('test'),
        options: { language: 'en' },
      });

      expect(result).toEqual({ text: mockText });
      expect(mockListen).toHaveBeenCalled();
    });
  });
});
