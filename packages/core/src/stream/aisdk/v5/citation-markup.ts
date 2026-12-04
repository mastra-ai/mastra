const START = '\uE200';
const END = '\uE201';
const SEPARATOR = '\uE202';
const marker = /\uE200[\w-]+(?:\uE202[\w-]+)+\uE201/g;

export function cleanCitationValues(value: Record<string, unknown>): Record<string, unknown>;
export function cleanCitationValues(value: unknown): unknown;
export function cleanCitationValues(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(marker, '');
  if (Array.isArray(value)) return value.map(cleanCitationValues);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, cleanCitationValues(child)]));
  }
  return value;
}

class MarkerScanner {
  #pending: string[] = [];
  #hasWord = false;
  #hasId = false;

  push(raw: string, decoded = raw): string {
    if (this.#pending.length === 0 && decoded !== START) return raw;
    if (this.#pending.length) {
      if (/^[\w-]$/.test(decoded)) {
        this.#hasWord = true;
        this.#pending.push(raw);
        return '';
      }
      if (decoded === SEPARATOR && this.#hasWord) {
        this.#hasId = true;
        this.#hasWord = false;
        this.#pending.push(raw);
        return '';
      }
      if (decoded === END && this.#hasId && this.#hasWord) {
        this.#reset();
        return '';
      }
    }
    const prefix = this.flush();
    if (decoded !== START) return prefix + raw;
    this.#pending.push(raw);
    return prefix;
  }

  #reset() {
    this.#pending = [];
    this.#hasWord = false;
    this.#hasId = false;
  }

  flush(): string {
    const text = this.#pending.join('');
    this.#reset();
    return text;
  }
}

export class CitationStreamSanitizer {
  #marker = new MarkerScanner();
  #containers: ('{' | '[')[] = [];
  #expectsKey = false;
  #string: 'key' | 'value' | undefined;
  #escape = '';
  #json: boolean;

  constructor(json = false) {
    this.#json = json;
  }

  push(delta: string): string {
    let output = '';
    for (const char of delta) {
      output += this.#json ? this.#pushJson(char) : this.#marker.push(char);
    }
    return output;
  }

  #pushJson(char: string): string {
    if (!this.#string) {
      if (char === '{' || char === '[') {
        this.#containers.push(char);
        this.#expectsKey = char === '{';
      } else if (char === '}' || char === ']') {
        this.#containers.pop();
        this.#expectsKey = false;
      } else if (char === ',') {
        this.#expectsKey = this.#containers.at(-1) === '{';
      } else if (char === ':') {
        this.#expectsKey = false;
      } else if (char === '"') {
        this.#string = this.#expectsKey ? 'key' : 'value';
      }
      return char;
    }
    if (this.#escape) {
      if (this.#escape === '\\' && char === 'u') {
        this.#escape += char;
        return '';
      }
      if (this.#escape.startsWith('\\u')) {
        if (!/^[0-9a-f]$/i.test(char)) {
          const invalid = this.#flushEscape();
          return invalid + this.#pushJson(char);
        }
        this.#escape += char;
        if (this.#escape.length < 6) return '';
        const decoded = String.fromCharCode(Number.parseInt(this.#escape.slice(2), 16));
        return this.#flushEscape(decoded);
      }
      this.#escape += char;
      return this.#flushEscape();
    }
    if (char === '\\') {
      this.#escape = char;
      return '';
    }
    if (char === '"') {
      this.#string = undefined;
      return this.#marker.flush() + char;
    }
    return this.#string === 'value' ? this.#marker.push(char) : char;
  }

  #flushEscape(decoded?: string): string {
    const raw = this.#escape;
    this.#escape = '';
    return this.#string === 'value' ? this.#marker.push(raw, decoded ?? raw) : raw;
  }

  flush(): string {
    return this.#marker.flush() + this.#escape;
  }
}
