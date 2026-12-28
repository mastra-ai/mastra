import { useRef, useState } from 'react';

/**
 * Asks through a host's callback and keeps the latest answer. A new ask clears the last answer, and an earlier ask
 * that answers late, or one a `reset` dropped, never shows. A failed ask leaves no answer.
 */
export function useLatestAnswer<Body, Answer>(ask: (body: Body) => Promise<Answer>) {
  const [answer, setAnswer] = useState<Answer>();
  const asked = useRef(0);

  const reset = () => {
    asked.current += 1;
    setAnswer(undefined);
  };
  const run = (body: Body) => {
    reset();
    const id = asked.current;
    ask(body).then(
      next => {
        if (id === asked.current) setAnswer(next);
      },
      () => undefined,
    );
  };

  return { answer, run, reset };
}
