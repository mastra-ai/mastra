const MARKER = '[vault:redacted]';
/** Shorter values match ordinary text too often to remove safely. */
const MIN_LENGTH = 4;

function base64(value: string) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value))).replace(/=+$/, '');
}

/** Basic auth doesn't fix a charset, so the bytes are read as both Latin-1 and UTF-8. */
function decodeBase64(value: string): string[] {
  try {
    const latin1 = atob(value);
    return [latin1, new TextDecoder().decode(Uint8Array.from(latin1, c => c.charCodeAt(0)))];
  } catch {
    return [];
  }
}

/** The value as `Headers` sends it, without surrounding HTTP whitespace. */
function trimHeader(value: string) {
  return value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
}

/** The secret inside a sent header value: `Bearer x` also yields `x`, and `Basic x` its decoded password. */
function headerSecrets(value: string): string[] {
  const [, scheme, rest] = /^(\S+)\s+(.+)$/.exec(value) ?? [];
  if (!scheme || !rest) return [value];
  const decoded = scheme.toLowerCase() === 'basic' ? decodeBase64(rest) : [];
  return [value, rest, ...decoded.flatMap(text => [text, text.slice(text.indexOf(':') + 1)])];
}

/** A secret as an API is likely to echo it: raw, or escaped for JSON, a URL, a form, HTML or base64. */
function spellings(secret: string): string[] {
  const json = JSON.stringify(secret).slice(1, -1);
  const asciiJson = json.replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const form = new URLSearchParams([['', secret]]).toString().slice(1);
  // A UTF-8 round trip replaces unpaired surrogates, which encodeURIComponent rejects.
  const uri = encodeURIComponent(new TextDecoder().decode(new TextEncoder().encode(secret)));
  const html = secret.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const quoted = html.replace(/"/g, '&quot;');
  const encoded = base64(secret);
  const lowerHex = (value: string) => value.replace(/%[0-9A-F]{2}/g, c => c.toLowerCase());
  return [
    secret,
    json,
    json.replace(/\//g, '\\/'),
    asciiJson,
    asciiJson.replace(/\//g, '\\/'),
    form,
    lowerHex(form),
    uri,
    lowerHex(uri),
    html,
    quoted,
    quoted.replace(/'/g, '&#39;'),
    quoted.replace(/'/g, '&#x27;'),
    encoded,
    encoded.replace(/\+/g, '-').replace(/\//g, '_'),
  ];
}

/** Removes the credential Vault sent from whatever the API sends back. */
export function createRedactor(secrets: string[], headers: Record<string, string>) {
  const needles = [...secrets, ...Object.values(headers).flatMap(value => headerSecrets(trimHeader(value)))]
    .flatMap(value => [value, trimHeader(value)])
    .filter(value => value.length >= MIN_LENGTH)
    .flatMap(spellings);
  // Longest first, so a secret that contains another is removed whole.
  const texts = [...new Set(needles)].sort((a, b) => b.length - a.length);
  const encoder = new TextEncoder();
  const marker = encoder.encode(MARKER);
  const byFirst = new Map<number, Uint8Array[]>();
  for (const bytes of texts.map(t => encoder.encode(t)).sort((a, b) => b.length - a.length))
    byFirst.set(bytes[0]!, [...(byFirst.get(bytes[0]!) ?? []), bytes]);

  /** Scrubs `input`. Unless `last`, stops at bytes that may be the start of a secret and returns them as `rest`. */
  const scrub = (input: Uint8Array, last: boolean) => {
    const out: Uint8Array[] = [];
    let from = 0;
    let at = 0;
    scan: while (at < input.length) {
      for (const needle of byFirst.get(input[at]!) ?? []) {
        const length = Math.min(needle.length, input.length - at);
        let same = 1;
        while (same < length && input[at + same] === needle[same]) same++;
        if (same < length) continue;
        if (length < needle.length) {
          if (last) continue;
          break scan;
        }
        if (at > from) out.push(input.slice(from, at));
        out.push(marker);
        at += needle.length;
        from = at;
        continue scan;
      }
      at++;
    }
    if (at > from) out.push(input.slice(from, at));
    return { out, rest: input.slice(at) };
  };

  return {
    text: (value: string) => texts.reduce((text, needle) => text.replaceAll(needle, MARKER), value),
    body(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
      if (texts.length === 0) return stream;
      let held: Uint8Array = new Uint8Array();
      return stream.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            const input = new Uint8Array(held.length + chunk.length);
            input.set(held);
            input.set(chunk, held.length);
            const { out, rest } = scrub(input, false);
            for (const part of out) controller.enqueue(part);
            held = rest;
          },
          flush(controller) {
            for (const part of scrub(held, true).out) controller.enqueue(part);
          },
        }),
      );
    },
  };
}
