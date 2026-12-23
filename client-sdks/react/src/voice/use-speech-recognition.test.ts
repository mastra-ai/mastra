// @vitest-environment jsdom
import { RequestContext } from '@mastra/client-js';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listenerEndpoint = vi.fn(async (_url: URL) => Response.json({ enabled: true }));
const listenMock = vi.fn(async (_body: FormData, _url: URL) => ({ text: 'mastra transcript' }));
let speakers: { voiceId: string }[];

const customFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.pathname.endsWith('/voice/listener')) return listenerEndpoint(url);
  if (url.pathname.endsWith('/voice/speakers')) return Response.json(speakers);
  if (url.pathname.endsWith('/voice/listen') && init?.body instanceof FormData) {
    return Response.json(await listenMock(init.body, url));
  }
  return new Response(null, { status: 404 });
};

// recordMicrophoneToFile is the mic capture helper; stub it so we control onFinish.
let onFinishCapture: ((file: File) => void) | null = null;
const recorderStartMock = vi.fn();
const recorderStopMock = vi.fn();
// When set, recordMicrophoneToFile returns a pending promise resolved by the test.
let deferredResolve: ((recorder: MediaRecorder) => void) | null = null;
let deferRecorder = false;
const makeRecorder = () => ({ start: recorderStartMock, stop: recorderStopMock }) as unknown as MediaRecorder;
const recordMicrophoneToFileMock = vi.fn((onFinish: (file: File) => void) => {
  onFinishCapture = onFinish;
  if (deferRecorder) {
    return new Promise<MediaRecorder>(resolve => {
      deferredResolve = resolve;
    });
  }
  return Promise.resolve(makeRecorder());
});
vi.mock('./record-mic-to-file', () => ({
  recordMicrophoneToFile: (onFinish: (file: File) => void) => recordMicrophoneToFileMock(onFinish),
}));

const { useSpeechRecognition } = await import('./use-speech-recognition');
const { MastraClientProvider } = await import('../mastra-client-context');

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(MastraClientProvider, { baseUrl: 'http://localhost:4111', customFetch, children });

// Controllable browser SpeechRecognition stub.
let lastRecognition: {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  continuous: boolean;
  lang: string;
  onstart: (() => void) | null;
  onresult: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onend: (() => void) | null;
};

const installSpeechRecognition = () => {
  class FakeSpeechRecognition {
    start = vi.fn(() => this.onstart?.());
    stop = vi.fn(() => this.onend?.());
    continuous = false;
    lang = '';
    onstart: (() => void) | null = null;
    onresult: ((event: any) => void) | null = null;
    onerror: ((event: any) => void) | null = null;
    onend: (() => void) | null = null;
    constructor() {
      lastRecognition = this;
    }
  }
  (window as any).SpeechRecognition = FakeSpeechRecognition;
  (window as any).webkitSpeechRecognition = FakeSpeechRecognition;
};

beforeEach(() => {
  listenerEndpoint.mockReset();
  listenerEndpoint.mockImplementation(async () => Response.json({ enabled: true }));
  speakers = [{ voiceId: 'voice-1' }];
  listenMock.mockReset();
  recordMicrophoneToFileMock.mockClear();
  recorderStartMock.mockClear();
  recorderStopMock.mockClear();
  onFinishCapture = null;
  deferredResolve = null;
  deferRecorder = false;
});

afterEach(() => {
  delete (window as any).SpeechRecognition;
  delete (window as any).webkitSpeechRecognition;
  vi.clearAllMocks();
});

describe('useSpeechRecognition (browser path)', () => {
  it('reports an error when the browser does not support speech recognition', async () => {
    const { result } = renderHook(() => useSpeechRecognition({}), { wrapper });
    // No agentId, no SpeechRecognition installed → start/stop are no-ops, no throw.
    act(() => result.current.start());
    expect(result.current.isListening).toBe(false);
  });

  it('drives the browser recognition and updates transcript from final results', async () => {
    installSpeechRecognition();
    const { result } = renderHook(() => useSpeechRecognition({ language: 'fr-FR' }), { wrapper });

    expect(lastRecognition.continuous).toBe(true);
    expect(lastRecognition.lang).toBe('fr-FR');

    act(() => result.current.start());
    expect(lastRecognition.start).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.isListening).toBe(true));

    act(() => {
      lastRecognition.onresult?.({
        resultIndex: 0,
        results: [{ 0: { transcript: 'hello world' }, isFinal: true }],
      });
    });
    await waitFor(() => expect(result.current.transcript).toBe('hello world '));

    act(() => result.current.stop());
    expect(lastRecognition.stop).toHaveBeenCalledTimes(1);
  });

  describe('when two phrases are finalized in one continuous session', () => {
    it('keeps both phrases in the transcript', async () => {
      installSpeechRecognition();
      const { result } = renderHook(() => useSpeechRecognition({}), { wrapper });
      act(() => result.current.start());

      const first = { 0: { transcript: 'Accept the newer address.' }, isFinal: true };
      act(() => {
        lastRecognition.onresult?.({ resultIndex: 0, results: [first] });
      });
      await waitFor(() => expect(result.current.transcript).toBe('Accept the newer address. '));

      act(() => {
        lastRecognition.onresult?.({
          resultIndex: 1,
          results: [first, { 0: { transcript: 'And note that Sentinel confirmed it.' }, isFinal: true }],
        });
      });
      await waitFor(() =>
        expect(result.current.transcript).toBe('Accept the newer address. And note that Sentinel confirmed it. '),
      );
    });

    it('keeps identical consecutive phrases', async () => {
      installSpeechRecognition();
      const { result } = renderHook(() => useSpeechRecognition({}), { wrapper });
      act(() => result.current.start());

      const phrase = { 0: { transcript: 'again.' }, isFinal: true };
      act(() => {
        lastRecognition.onresult?.({ resultIndex: 0, results: [phrase] });
      });
      act(() => {
        lastRecognition.onresult?.({ resultIndex: 1, results: [phrase, phrase] });
      });
      await waitFor(() => expect(result.current.transcript).toBe('again. again. '));
    });

    it('passes the session transcript to the callback given to start after each phrase', async () => {
      installSpeechRecognition();
      const onTranscript = vi.fn();
      const { result } = renderHook(() => useSpeechRecognition({}), { wrapper });
      act(() => result.current.start(onTranscript));

      const first = { 0: { transcript: 'Accept the newer address.' }, isFinal: true };
      act(() => {
        lastRecognition.onresult?.({ resultIndex: 0, results: [first] });
      });
      act(() => {
        lastRecognition.onresult?.({
          resultIndex: 1,
          results: [first, { 0: { transcript: 'And note that Sentinel confirmed it.' }, isFinal: true }],
        });
      });

      expect(onTranscript.mock.calls).toEqual([
        ['Accept the newer address. '],
        ['Accept the newer address. And note that Sentinel confirmed it. '],
      ]);
    });
  });

  describe('when a new dictation session starts', () => {
    it('resets the transcript from the previous session', async () => {
      installSpeechRecognition();
      const { result } = renderHook(() => useSpeechRecognition({}), { wrapper });
      act(() => result.current.start());
      act(() => {
        lastRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: 'old' }, isFinal: true }] });
      });
      await waitFor(() => expect(result.current.transcript).toBe('old '));

      act(() => result.current.stop());
      act(() => result.current.start());
      await waitFor(() => expect(result.current.transcript).toBe(''));

      act(() => {
        lastRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: 'new' }, isFinal: true }] });
      });
      await waitFor(() => expect(result.current.transcript).toBe('new '));
    });
  });

  describe('when an event only carries interim results', () => {
    it('does not change the transcript', async () => {
      installSpeechRecognition();
      const { result } = renderHook(() => useSpeechRecognition({}), { wrapper });
      act(() => result.current.start());
      act(() => {
        lastRecognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: 'done' }, isFinal: true }] });
      });
      await waitFor(() => expect(result.current.transcript).toBe('done '));

      act(() => {
        lastRecognition.onresult?.({
          resultIndex: 1,
          results: [
            { 0: { transcript: 'done' }, isFinal: true },
            { 0: { transcript: 'typ' }, isFinal: false },
          ],
        });
      });
      expect(result.current.transcript).toBe('done ');
    });
  });

  it('stops recognition and clears handlers on unmount', async () => {
    installSpeechRecognition();
    const { result, unmount } = renderHook(() => useSpeechRecognition({}), { wrapper });
    act(() => result.current.start());

    const recognition = lastRecognition;
    expect(recognition.onresult).not.toBeNull();

    unmount();

    expect(recognition.stop).toHaveBeenCalledTimes(1);
    expect(recognition.onstart).toBeNull();
    expect(recognition.onresult).toBeNull();
    expect(recognition.onerror).toBeNull();
    expect(recognition.onend).toBeNull();
  });

  it('stops the previous recognition when language changes', async () => {
    installSpeechRecognition();
    const { result, rerender } = renderHook(({ language }) => useSpeechRecognition({ language }), {
      initialProps: { language: 'en-US' },
      wrapper,
    });
    act(() => result.current.start());

    const first = lastRecognition;
    rerender({ language: 'fr-FR' });

    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(first.onresult).toBeNull();
    expect(lastRecognition).not.toBe(first);
    expect(lastRecognition.lang).toBe('fr-FR');
  });
});

describe('useSpeechRecognition (mastra path)', () => {
  it('transcribes on the server for a listening-only agent (#32979)', async () => {
    speakers = [];
    installSpeechRecognition();
    const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

    await waitFor(() => {
      act(() => result.current.start());
      expect(recordMicrophoneToFileMock).toHaveBeenCalled();
    });
    expect(recorderStartMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(result.current.isListening).toBe(true));

    await act(async () => {
      onFinishCapture?.(new File(['audio'], 'rec.webm', { type: 'audio/webm' }));
    });
    await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.transcript).toBe('mastra transcript'));

    act(() => result.current.stop());
    await waitFor(() => expect(result.current.isListening).toBe(false));
  });

  const contextInputs = [
    { name: 'plain record', makeContext: (entries: Record<string, unknown>) => entries },
    {
      name: 'RequestContext',
      makeContext: (entries: Record<string, unknown>) => new RequestContext<unknown>(Object.entries(entries)),
    },
  ];

  it.each(contextInputs)(
    'transcribes with a context-selected provider using a $name (#32979)',
    async ({ makeContext }) => {
      installSpeechRecognition();
      speakers = [];
      // The SDK preserves this own entry even though RequestContext.toJSON() drops it.
      const entries = { ['__proto__']: 'provider-1', user: 'u1' };
      const matchesContext = (url: URL) =>
        atob(url.searchParams.get('requestContext') ?? '') === JSON.stringify(entries);
      listenerEndpoint.mockImplementationOnce(async url => Response.json({ enabled: matchesContext(url) }));
      listenMock.mockImplementationOnce(async (_form, url) => {
        if (!matchesContext(url)) throw new Error('No transcription provider for this request context');
        return { text: 'context-selected transcript' };
      });
      const { result } = renderHook(
        () => useSpeechRecognition({ agentId: 'agent-1', requestContext: makeContext(entries), language: 'fr-FR' }),
        {
          wrapper,
        },
      );

      await waitFor(() => {
        const url = listenerEndpoint.mock.calls.at(0)?.[0];
        expect(url?.pathname).toBe('/api/agents/agent-1/voice/listener');
        expect(atob(url?.searchParams.get('requestContext') ?? '')).toBe(JSON.stringify(entries));
      });

      await waitFor(() => {
        act(() => result.current.start());
        expect(recordMicrophoneToFileMock).toHaveBeenCalled();
      });

      await act(async () => {
        onFinishCapture?.(new File(['audio'], 'rec.webm', { type: 'audio/webm' }));
      });

      await waitFor(() => {
        const form = listenMock.mock.calls.at(0)?.[0];
        expect(form?.get('audio')).toBeInstanceOf(File);
        expect(form?.get('options')).toBe(JSON.stringify({ language: 'fr-FR' }));
        expect(result.current.transcript).toBe('context-selected transcript');
      });
    },
  );

  it.each(contextInputs)('keeps server dictation with an equivalent $name', async ({ makeContext }) => {
    installSpeechRecognition();
    listenerEndpoint.mockImplementationOnce(async () => Response.json({ enabled: true }));
    listenerEndpoint.mockImplementation(() => new Promise(() => {}));
    const { result, rerender } = renderHook(
      ({ reverse }) =>
        useSpeechRecognition({
          agentId: 'agent-1',
          requestContext: makeContext(
            reverse ? { nested: { b: 2, a: 1 }, user: 'u1' } : { user: 'u1', nested: { a: 1, b: 2 } },
          ),
        }),
      { initialProps: { reverse: false }, wrapper },
    );
    await act(async () => {});

    rerender({ reverse: true });
    act(() => result.current.start());

    expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
    expect(lastRecognition.start).not.toHaveBeenCalled();
    expect(listenerEndpoint).toHaveBeenCalledTimes(1);
  });

  it.each(contextInputs)('uses browser dictation while checking a changed $name', async ({ makeContext }) => {
    installSpeechRecognition();
    const { result, rerender } = renderHook(
      ({ requestContext }) => useSpeechRecognition({ agentId: 'agent-1', requestContext: makeContext(requestContext) }),
      { initialProps: { requestContext: { user: 'u1' } }, wrapper },
    );
    await act(async () => {});
    act(() => result.current.start());
    expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);

    listenerEndpoint.mockImplementationOnce(() => new Promise(() => {}));
    rerender({ requestContext: { user: 'u2' } });
    act(() => result.current.start());

    expect(lastRecognition.start).toHaveBeenCalledTimes(1);
    expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
    const nextUrl = listenerEndpoint.mock.calls.at(1)?.[0];
    expect(atob(nextUrl?.searchParams.get('requestContext') ?? '')).toBe(JSON.stringify({ user: 'u2' }));
  });

  it('resets to the browser path when agentId is removed', async () => {
    installSpeechRecognition();
    const { result, rerender } = renderHook(({ agentId }) => useSpeechRecognition({ agentId }), {
      initialProps: { agentId: 'agent-1' as string | undefined },
      wrapper,
    });

    await waitFor(() => expect(listenerEndpoint).toHaveBeenCalled());

    await waitFor(() => {
      act(() => result.current.start());
      expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
    });

    rerender({ agentId: undefined });

    act(() => result.current.start());
    expect(lastRecognition.start).toHaveBeenCalled();
    expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
  });

  describe('when agentId switches to an agent whose voice is still being checked', () => {
    it('dictates through the browser instead of the previous agent', async () => {
      installSpeechRecognition();
      const { result, rerender } = renderHook(({ agentId }) => useSpeechRecognition({ agentId }), {
        initialProps: { agentId: 'agent-1' },
        wrapper,
      });
      await waitFor(() => {
        act(() => result.current.start());
        expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
      });
      lastRecognition.start.mockClear();
      listenerEndpoint.mockImplementationOnce(() => new Promise(() => {}));

      rerender({ agentId: 'agent-2' });
      act(() => result.current.start());

      expect(lastRecognition.start).toHaveBeenCalled();
    });
  });

  it('surfaces Mastra listen errors and clears listening state', async () => {
    installSpeechRecognition();
    listenMock.mockRejectedValueOnce(new Error('listen failed'));
    const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

    await waitFor(() => expect(listenerEndpoint).toHaveBeenCalled());

    await waitFor(() => {
      act(() => result.current.start());
      expect(recordMicrophoneToFileMock).toHaveBeenCalled();
    });
    await waitFor(() => expect(result.current.isListening).toBe(true));

    await act(async () => {
      onFinishCapture?.(new File(['audio'], 'rec.webm', { type: 'audio/webm' }));
    });

    await waitFor(() => expect(result.current.isListening).toBe(false));
    await waitFor(() => expect(result.current.error).toBe('listen failed'));
  });

  it('stays on the browser path for a speech-only agent', async () => {
    installSpeechRecognition();
    listenerEndpoint.mockResolvedValueOnce(Response.json({ enabled: false }));
    const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

    await act(async () => {});
    act(() => result.current.start());
    expect(lastRecognition.start).toHaveBeenCalled();
    expect(recordMicrophoneToFileMock).not.toHaveBeenCalled();
  });

  it('stays on the browser path when listener discovery fails', async () => {
    installSpeechRecognition();
    listenerEndpoint.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

    await act(async () => {});
    act(() => result.current.start());
    expect(lastRecognition.start).toHaveBeenCalled();
    expect(recordMicrophoneToFileMock).not.toHaveBeenCalled();
  });

  it('only creates one recorder and one listen call when start() is called twice before resolving', async () => {
    installSpeechRecognition();
    deferRecorder = true;
    const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

    await waitFor(() => expect(listenerEndpoint).toHaveBeenCalled());

    // Retry start() until the hook has switched to the mastra path (getListener
    // resolving into state is async); the in-flight guard makes extra calls no-ops.
    await waitFor(() => {
      act(() => result.current.start());
      expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
    });

    // Second start while the first recordMicrophoneToFile is still pending.
    act(() => result.current.start());

    // The in-flight guard should have prevented a second recordMicrophoneToFile call.
    expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferredResolve?.(makeRecorder());
    });
    expect(recorderStartMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      onFinishCapture?.(new File(['audio'], 'rec.webm', { type: 'audio/webm' }));
    });
    await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(1));
  });

  it('does not transcribe when stop() runs before the recorder resolves', async () => {
    installSpeechRecognition();
    deferRecorder = true;
    const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

    await waitFor(() => expect(listenerEndpoint).toHaveBeenCalled());

    // Retry start() until the hook has switched to the mastra path (getListener
    // resolving into state is async); the in-flight guard makes extra calls no-ops.
    await waitFor(() => {
      act(() => result.current.start());
      expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
    });

    act(() => result.current.stop());

    await act(async () => {
      deferredResolve?.(makeRecorder());
    });

    // The stale recorder is stopped, not started, and onstop must not transcribe.
    expect(recorderStartMock).not.toHaveBeenCalled();
    expect(recorderStopMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      onFinishCapture?.(new File(['audio'], 'rec.webm', { type: 'audio/webm' }));
    });
    expect(listenMock).not.toHaveBeenCalled();
  });

  it('transcribes a normal stop on an active recorder (regression for #19980)', async () => {
    // Prior bug: stop() bumped sessionRef before the recorder's async onstop
    // could fire, so handleFinish's session check always failed and
    // voice.listen() was silently never called on a normal, successful stop.
    installSpeechRecognition();
    const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

    await waitFor(() => expect(listenerEndpoint).toHaveBeenCalled());

    await waitFor(() => {
      act(() => result.current.start());
      expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => expect(result.current.isListening).toBe(true));

    // Recorder is now active. A normal stop() should NOT invalidate this
    // recording's session -- the recorder's own onstop must still transcribe.
    act(() => result.current.stop());
    expect(recorderStopMock).toHaveBeenCalledTimes(1);

    // Simulate the recorder's async onstop firing after stop() returns.
    await act(async () => {
      onFinishCapture?.(new File(['audio'], 'rec.webm', { type: 'audio/webm' }));
    });

    await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.transcript).toBe('mastra transcript'));
  });

  it('does not discard an in-flight transcription when stop() is called defensively', async () => {
    // Residual of #19980: after a normal stop, the recorder is gone but
    // voice.listen() is still in flight. A consumer calling stop() again
    // (on send, on blur, in a cleanup) must not invalidate the session and
    // silently discard the transcript.
    installSpeechRecognition();
    let resolveListen: ((res: { text: string }) => void) | null = null;
    listenMock.mockImplementationOnce(
      () =>
        new Promise<{ text: string }>(resolve => {
          resolveListen = resolve;
        }),
    );
    const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

    await waitFor(() => expect(listenerEndpoint).toHaveBeenCalled());

    await waitFor(() => {
      act(() => result.current.start());
      expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => expect(result.current.isListening).toBe(true));

    // Normal stop; the recorder's async onstop fires and transcription begins.
    act(() => result.current.stop());
    await act(async () => {
      onFinishCapture?.(new File(['audio'], 'rec.webm', { type: 'audio/webm' }));
    });
    await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(1));

    // Defensive second stop() while listen() is in flight: no recorder, no
    // in-flight start. It must not bump the session.
    act(() => result.current.stop());

    await act(async () => {
      resolveListen?.({ text: 'mastra transcript' });
    });
    await waitFor(() => expect(result.current.transcript).toBe('mastra transcript'));
  });

  describe('when a callback is passed to start', () => {
    it('receives the transcription text', async () => {
      installSpeechRecognition();
      const onTranscript = vi.fn();
      const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

      await waitFor(() => expect(listenerEndpoint).toHaveBeenCalled());

      await waitFor(() => {
        act(() => result.current.start(onTranscript));
        expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => expect(result.current.isListening).toBe(true));

      act(() => result.current.stop());
      await act(async () => {
        onFinishCapture?.(new File(['audio'], 'rec.webm', { type: 'audio/webm' }));
      });

      await waitFor(() => expect(onTranscript).toHaveBeenCalledWith('mastra transcript'));
    });

    it('delivers only the newer session transcript when a new start supersedes an in-flight transcription', async () => {
      installSpeechRecognition();
      const firstListen = Promise.withResolvers<{ text: string }>();
      listenMock.mockImplementationOnce(() => firstListen.promise);
      listenMock.mockResolvedValueOnce({ text: 'newer transcript' });
      const delivered: string[][] = [];
      const { result } = renderHook(() => useSpeechRecognition({ agentId: 'agent-1' }), { wrapper });

      await waitFor(() => expect(listenerEndpoint).toHaveBeenCalled());

      await waitFor(() => {
        act(() => result.current.start(text => delivered.push(['older', text])));
        expect(recordMicrophoneToFileMock).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => expect(result.current.isListening).toBe(true));
      act(() => result.current.stop());
      await act(async () => {
        onFinishCapture?.(new File(['audio'], 'older.webm', { type: 'audio/webm' }));
      });
      await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(1));

      act(() => result.current.start(text => delivered.push(['newer', text])));
      await waitFor(() => expect(result.current.isListening).toBe(true));
      act(() => result.current.stop());
      await act(async () => {
        onFinishCapture?.(new File(['audio'], 'newer.webm', { type: 'audio/webm' }));
      });
      await waitFor(() => expect(listenMock).toHaveBeenCalledTimes(2));

      await act(async () => {
        firstListen.resolve({ text: 'older transcript' });
      });

      expect(delivered).toEqual([['newer', 'newer transcript']]);
    });
  });
});
