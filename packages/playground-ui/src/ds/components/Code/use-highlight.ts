import { useEffect, useEffectEvent, useRef, useState } from 'react';

import { highlight } from '../CodeEditor/highlight';
import type { HighlightResult } from '../CodeEditor/highlight';

export interface Highlighted extends HighlightResult {
  lang: string;
}

/**
 * Tokens land a pass behind the code, so the value may still describe the previous code.
 *
 * At most one pass runs at a time. Code that arrives while a pass runs is picked up when it
 * finishes, so a stream is highlighted as fast as passes complete, never once per delta.
 */
export function useHighlight(code: string, lang: string | undefined): Highlighted | null {
  const [highlighted, setHighlighted] = useState<Highlighted | null>(null);
  // Read by the next pass so a streaming block re-parses only its new tail.
  const latest = useRef<Highlighted | null>(null);
  const passRunning = useRef(false);
  const mounted = useRef(false);

  const currentInput = useEffectEvent(() => ({ code, lang }));

  const runPasses = useEffectEvent(async () => {
    passRunning.current = true;
    try {
      let input = currentInput();
      while (mounted.current && input.lang) {
        const previous = latest.current?.lang === input.lang ? latest.current : undefined;
        if (previous?.code === input.code) return;

        const result = await highlight(input.code, input.lang, previous).catch(() => null);
        if (!mounted.current) return;
        if (result?.tokens.length) {
          latest.current = { ...result, lang: input.lang };
          setHighlighted(latest.current);
        }

        const next = currentInput();
        if (next.code === input.code && next.lang === input.lang) return;
        input = next;
      }
    } finally {
      passRunning.current = false;
    }
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!lang || passRunning.current) return;
    void runPasses();
  }, [code, lang]);

  return lang ? highlighted : null;
}
