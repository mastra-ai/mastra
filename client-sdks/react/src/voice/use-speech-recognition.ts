import { parseClientRequestContext } from '@mastra/client-js';
import type { MastraClient } from '@mastra/client-js';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useMastraClient } from '../mastra-client-context';
import { recordMicrophoneToFile } from './record-mic-to-file';

type Agent = ReturnType<MastraClient['getAgent']>;
type VoiceRequestContext = Parameters<Agent['voice']['getListener']>[0];

export interface SpeechRecognitionState {
  isListening: boolean;
  transcript: string;
  error: string | null;
}

export interface UseSpeechRecognitionArgs {
  language?: string;
  agentId?: string;
  requestContext?: VoiceRequestContext;
}

type SpeechRecognitionResult = SpeechRecognitionState & {
  start: (onTranscript?: (transcript: string) => void) => void;
  stop: () => void;
};

interface VoiceAgentCheck {
  agentId: string;
  agent?: Agent;
  contextKey?: string;
}

// Compare the JSON values sent over the wire, independent of object key order.
const serializeVoiceContext = (requestContext: VoiceRequestContext): string | undefined | null => {
  try {
    return JSON.stringify(parseClientRequestContext(requestContext), (_key, value) => {
      if (value && Object.getPrototypeOf(value) === Object.prototype) {
        return Object.fromEntries(
          Object.keys(value)
            .sort()
            .map(key => [key, value[key]]),
        );
      }
      return value;
    });
  } catch {
    // An unserializable context cannot be sent to the server; keep browser recognition available.
    return null;
  }
};

const UNSUPPORTED_ERROR = 'Speech Recognition not supported in this browser';

const browserSupportsSpeechRecognition = () => 'SpeechRecognition' in window || 'webkitSpeechRecognition' in window;
const subscribeToNothing = () => () => {};
const assumeSupportedOnServer = () => true;

export const useSpeechRecognition = ({
  language = 'en-US',
  agentId,
  requestContext,
}: UseSpeechRecognitionArgs): SpeechRecognitionResult => {
  const client = useMastraClient();
  const contextKey = agentId ? serializeVoiceContext(requestContext) : undefined;
  const [voiceAgentCheck, setVoiceAgentCheck] = useState<VoiceAgentCheck>();

  useEffect(() => {
    if (!agentId || contextKey === null) return;
    let cancelled = false;
    const candidate = client.getAgent(agentId);

    const check = async () => {
      try {
        const { enabled } = await candidate.voice.getListener(
          contextKey === undefined ? undefined : JSON.parse(contextKey),
        );
        if (!cancelled) {
          setVoiceAgentCheck({ agentId, agent: enabled ? candidate : undefined, contextKey });
        }
      } catch {
        if (!cancelled) {
          setVoiceAgentCheck({ agentId, contextKey });
        }
      }
    };

    void check();

    return () => {
      cancelled = true;
    };
  }, [agentId, client, contextKey]);

  const checkedContext =
    voiceAgentCheck?.agentId === agentId && voiceAgentCheck?.contextKey === contextKey ? voiceAgentCheck : undefined;
  const agent = checkedContext?.agent;

  const browserSpeechRecognition = useBrowserSpeechRecognition({ language });
  const mastraSpeechRecognition = useMastraSpeechToText({ agent, language, contextKey: checkedContext?.contextKey });

  if (!agent) {
    return browserSpeechRecognition;
  }

  return mastraSpeechRecognition;
};

const useBrowserSpeechRecognition = ({ language = 'en-US' }: { language?: string }): SpeechRecognitionResult => {
  const speechRecognitionRef = useRef<any>(null);
  const supported = useSyncExternalStore(subscribeToNothing, browserSupportsSpeechRecognition, assumeSupportedOnServer);
  const [state, setState] = useState<SpeechRecognitionState>({
    isListening: false,
    transcript: '',
    error: null,
  });

  const start = (onTranscript?: (transcript: string) => void) => {
    const recognition = speechRecognitionRef.current;
    if (!recognition) return;
    recognition.start();

    let sessionTranscript = '';
    recognition.onresult = (event: any) => {
      let finalTranscript = '';

      for (let i = event.resultIndex; i < event.results.length; i++) {
        const transcript = event.results[i][0].transcript;
        if (event.results[i].isFinal) {
          finalTranscript += transcript + ' ';
        }
      }

      if (!finalTranscript) return;
      // Continuous mode emits one event per finalized phrase with an advancing
      // resultIndex, so append to the session transcript instead of replacing it.
      sessionTranscript += finalTranscript;
      setState(prev => ({ ...prev, transcript: sessionTranscript }));
      onTranscript?.(sessionTranscript);
    };
  };

  const stop = () => {
    if (!speechRecognitionRef.current) return;
    speechRecognitionRef.current.stop();
  };

  useEffect(() => {
    if (!browserSupportsSpeechRecognition()) return;

    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    const recognition = new SpeechRecognition();
    speechRecognitionRef.current = recognition;

    recognition.continuous = true;
    recognition.lang = language;

    recognition.onstart = () => {
      setState(prev => ({ ...prev, isListening: true, error: null, transcript: '' }));
    };

    recognition.onerror = (event: any) => {
      setState(prev => ({ ...prev, error: `Error: ${event.error}` }));
    };

    recognition.onend = () => setState(prev => ({ ...prev, isListening: false }));

    return () => {
      try {
        recognition.stop();
      } catch {
        // ignore: recognition may not be running
      }
      recognition.onstart = null;
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      speechRecognitionRef.current = null;
    };
  }, [language]);

  return {
    ...state,
    error: supported ? state.error : UNSUPPORTED_ERROR,
    start,
    stop,
  };
};

const useMastraSpeechToText = ({
  agent,
  language,
  contextKey,
}: {
  agent?: Agent;
  language: string;
  contextKey?: string;
}): SpeechRecognitionResult => {
  const [state, setState] = useState<SpeechRecognitionState>({
    isListening: false,
    transcript: '',
    error: null,
  });
  const recorderRef = useRef<MediaRecorder | null>(null);
  const sessionRef = useRef(0);
  const startInFlightRef = useRef(false);

  useEffect(() => {
    return () => {
      sessionRef.current += 1;
      startInFlightRef.current = false;
      recorderRef.current?.stop();
      recorderRef.current = null;
    };
  }, [agent]);

  const handleFinish = (session: number, onTranscript?: (transcript: string) => void) => (file: File) => {
    if (!agent || session !== sessionRef.current) return;

    recorderRef.current = null;
    setState(prev => ({ ...prev, isListening: false }));

    void agent.voice
      .listen(file, { language }, contextKey === undefined ? undefined : JSON.parse(contextKey))
      .then(res => {
        if (session !== sessionRef.current) return;
        setState(prev => ({ ...prev, transcript: res.text, error: null }));
        onTranscript?.(res.text);
      })
      .catch(error => {
        if (session !== sessionRef.current) return;
        const message = error instanceof Error ? error.message : 'Failed to transcribe speech';
        setState(prev => ({ ...prev, error: message }));
      });
  };

  const start = (onTranscript?: (transcript: string) => void) => {
    if (!agent || startInFlightRef.current || recorderRef.current) return;

    startInFlightRef.current = true;
    // Bump the session here (not in stop()) so a normal stop's onstop callback
    // still matches sessionRef.current. Only a new start (or unmount) should
    // invalidate a prior in-flight recording's result.
    // See: https://github.com/mastra-ai/mastra/issues/19980
    sessionRef.current += 1;
    const session = sessionRef.current;

    void recordMicrophoneToFile(handleFinish(session, onTranscript))
      .then(recorder => {
        startInFlightRef.current = false;
        if (session !== sessionRef.current) {
          try {
            recorder.stop();
          } catch {
            // ignore: recorder was never started
          }
          return;
        }
        recorderRef.current = recorder;
        setState(prev => ({ ...prev, isListening: true, error: null }));
        recorder.start();
      })
      .catch(error => {
        startInFlightRef.current = false;
        if (session !== sessionRef.current) return;
        const message = error instanceof Error ? error.message : 'Failed to start speech recording';
        setState(prev => ({ ...prev, isListening: false, error: message }));
      });
  };

  const stop = () => {
    if (recorderRef.current) {
      // An active recording — its session was fixed at start() time and hasn't
      // changed, so its own onstop/handleFinish will complete normally.
      recorderRef.current.stop();
      recorderRef.current = null;
    } else if (startInFlightRef.current) {
      // No recorder yet but a start() is still in-flight. Invalidate the
      // session so that start's resolution knows to abort (stop the recorder
      // instead of assigning/starting it) rather than silently proceeding.
      sessionRef.current += 1;
    }
    // Otherwise the hook is idle, or a finished recording's transcription is
    // still in flight — bumping the session then would silently discard the
    // transcript (the same failure class as #19980, in a narrower window).
    startInFlightRef.current = false;
    setState(prev => ({ ...prev, isListening: false }));
  };

  return {
    ...state,
    start,
    stop,
  };
};
