const RECORD_SEPARATOR = '\x1E';

/**
 * Parses UTF-8 JSON values delimited by the record separator character.
 */
export function createRecordSeparatorJsonTransform<T>(): TransformStream<ArrayBuffer, T> {
  const decoder = new TextDecoder();
  let buffer = '';

  const processCompleteRecords = (controller: TransformStreamDefaultController<T>) => {
    let separatorIndex = buffer.indexOf(RECORD_SEPARATOR);

    while (separatorIndex !== -1) {
      const record = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(separatorIndex + RECORD_SEPARATOR.length);

      if (record) {
        controller.enqueue(JSON.parse(record) as T);
      }

      separatorIndex = buffer.indexOf(RECORD_SEPARATOR);
    }
  };

  return new TransformStream<ArrayBuffer, T>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      processCompleteRecords(controller);
    },
    flush(controller) {
      buffer += decoder.decode();
      processCompleteRecords(controller);

      if (buffer) {
        controller.enqueue(JSON.parse(buffer) as T);
      }
    },
  });
}

/** One Server-Sent Events frame. `data` is undefined for a frame that carries none, such as a `: ping` comment. */
export interface SseFrame {
  /** The frame's `event:` name, `message` when it names none. */
  event: string;
  data: string | undefined;
}

function parseSseFrame(frame: string): SseFrame {
  let event = 'message';
  const dataLines: string[] = [];

  for (const line of frame.split('\n')) {
    if (line.startsWith('data:')) {
      const value = line.slice('data:'.length);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    } else if (line.startsWith('event:')) {
      event = line.slice('event:'.length).trim() || 'message';
    }
  }

  return { event, data: dataLines.length > 0 ? dataLines.join('\n') : undefined };
}

/**
 * Reads UTF-8 Server-Sent Events, whatever line ending the server uses (`\r\n`, `\r` or `\n`), and turns each
 * blank-line-delimited frame into a value with `read`. A frame `read` answers `undefined` for is dropped.
 */
export function createSseTransform<T>(read: (frame: SseFrame) => T | undefined): TransformStream<ArrayBuffer, T> {
  const decoder = new TextDecoder();
  let buffer = '';
  // A CRLF split across two reads: normalizing the lone \r now would fabricate a blank line and cut the
  // frame in half, so it waits for the next read.
  let danglingCR = false;

  const append = (text: string, isFinal: boolean) => {
    const pending = danglingCR ? `\r${text}` : text;
    danglingCR = !isFinal && pending.endsWith('\r');
    buffer += (danglingCR ? pending.slice(0, -1) : pending).replace(/\r\n?/g, '\n');
  };

  const emit = (frame: string, controller: TransformStreamDefaultController<T>) => {
    if (frame.trim() === '') return;
    const value = read(parseSseFrame(frame));
    if (value !== undefined) controller.enqueue(value);
  };

  const processCompleteFrames = (controller: TransformStreamDefaultController<T>) => {
    let start = 0;
    let separator: number;
    while ((separator = buffer.indexOf('\n\n', start)) !== -1) {
      emit(buffer.slice(start, separator), controller);
      start = separator + 2;
    }
    if (start > 0) buffer = buffer.slice(start);
  };

  return new TransformStream<ArrayBuffer, T>({
    transform(chunk, controller) {
      append(decoder.decode(chunk, { stream: true }), false);
      processCompleteFrames(controller);
    },
    flush(controller) {
      append(decoder.decode(), true);
      processCompleteFrames(controller);
      emit(buffer, controller);
      buffer = '';
    },
  });
}

/**
 * Parses UTF-8 JSON payloads from blank-line-delimited Server-Sent Events.
 */
export function createSseJsonTransform<T>(): TransformStream<ArrayBuffer, T> {
  return createSseTransform<T>(({ data }) => {
    // Mirror processMastraStream: hono SSE adapters terminate with `data: [DONE]\n\n`.
    if (data === undefined || data === '[DONE]') return undefined;
    return JSON.parse(data) as T;
  });
}
