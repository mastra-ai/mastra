import type { TiktokenModel, TiktokenEncoding, Tiktoken } from 'js-tiktoken';
import { encodingForModel, getEncoding } from 'js-tiktoken';
import type { TokenChunkOptions } from '../types';

import { TextTransformer } from './text';

interface Tokenizer {
  overlap: number;
  tokensPerChunk: number;
  decode: (tokens: number[]) => string;
  encode: (text: string) => number[];
}

const REPLACEMENT_CHARACTER = '\uFFFD';

/**
 * Splits `text` into windows of at most `tokenizer.tokensPerChunk` tokens.
 *
 * Windows are aligned to character boundaries. Decoding a window that is cut
 * through the middle of a character turns its partial bytes into U+FFFD, which
 * corrupts the chunk and breaks `addStartIndex` lookups, so a window is
 * shortened until it ends on a complete character and the next window starts on
 * a complete character as well. A literal U+FFFD in the source is preserved:
 * only an incomplete character decoded as a replacement character is rejected.
 */
export function splitTextOnTokens({ text, tokenizer }: { text: string; tokenizer: Tokenizer }): string[] {
  const splits: string[] = [];
  const inputIds = tokenizer.encode(text);
  /** Decoded source, computed lazily so ordinary text pays no extra full decode. */
  let canonicalSource: string | undefined;

  /**
   * Decodes the token range `[from, to)` and reports whether it ends on a
   * character boundary. `fromTextOffset` is the offset of the range's first
   * character in the decoded source.
   */
  const decodeRange = (
    from: number,
    to: number,
    fromTextOffset: number,
  ): { chunk: string; endsOnCharacter: boolean } => {
    const chunk = tokenizer.decode(inputIds.slice(from, to));
    if (!chunk.endsWith(REPLACEMENT_CHARACTER)) {
      return { chunk, endsOnCharacter: true };
    }
    // The range ends in U+FFFD: accept it only when the source really holds that
    // text there, which keeps a literal U+FFFD and rejects a partial character.
    canonicalSource ??= tokenizer.decode(inputIds);
    return { chunk, endsOnCharacter: canonicalSource.startsWith(chunk, fromTextOffset) };
  };

  let startIdx = 0;
  /** Offset in the decoded source of the window that starts at `startIdx`. */
  let startTextOffset = 0;

  while (startIdx < inputIds.length) {
    let endIdx = Math.min(startIdx + tokenizer.tokensPerChunk, inputIds.length);
    let window = decodeRange(startIdx, endIdx, startTextOffset);

    // Shorten the window until it ends on a complete character. A window always
    // keeps at least one token, so a single character needing more tokens than
    // the chunk size is reported instead of emitted partially.
    while (!window.endsOnCharacter && endIdx - startIdx > 1) {
      endIdx -= 1;
      window = decodeRange(startIdx, endIdx, startTextOffset);
    }

    if (!window.endsOnCharacter) {
      throw new Error(
        `Token chunk maxSize (${tokenizer.tokensPerChunk}) is too small to hold a complete character at offset ${startTextOffset}. Increase maxSize so every chunk can hold at least one complete character.`,
      );
    }

    splits.push(window.chunk);

    if (endIdx === inputIds.length) {
      break;
    }

    // Overlap the previous window, then advance the start until it also lands on
    // a complete character. `startIdx + 1` keeps the traversal progressing when
    // the overlap does not fit in the shortened window.
    let nextStartIdx = Math.max(startIdx + 1, endIdx - tokenizer.overlap);
    let prefix = decodeRange(startIdx, nextStartIdx, startTextOffset);

    while (!prefix.endsOnCharacter && nextStartIdx < endIdx) {
      nextStartIdx += 1;
      prefix = decodeRange(startIdx, nextStartIdx, startTextOffset);
    }

    startTextOffset += prefix.chunk.length;
    startIdx = nextStartIdx;
  }

  return splits;
}

export class TokenTransformer extends TextTransformer {
  private tokenizer: Tiktoken;
  private allowedArray: string[] | 'all';
  private disallowedArray: string[] | 'all';

  constructor({
    encodingName = 'cl100k_base',
    modelName,
    tokenizer: existingTokenizer,
    allowedSpecial = new Set(),
    disallowedSpecial = 'all',
    options = {},
  }: {
    encodingName?: TiktokenEncoding;
    modelName?: TiktokenModel;
    tokenizer?: Tiktoken;
    allowedSpecial?: Set<string> | 'all';
    disallowedSpecial?: Set<string> | 'all';
    options: TokenChunkOptions;
  }) {
    super(options);

    if (existingTokenizer) {
      this.tokenizer = existingTokenizer;
    } else {
      try {
        this.tokenizer = modelName ? encodingForModel(modelName) : getEncoding(encodingName);
      } catch {
        throw new Error('Could not load tiktoken encoding. Please install it with `npm install js-tiktoken`.');
      }
    }

    this.allowedArray = allowedSpecial === 'all' ? 'all' : Array.from(allowedSpecial);
    this.disallowedArray = disallowedSpecial === 'all' ? 'all' : Array.from(disallowedSpecial);
  }

  splitText({ text }: { text: string }): string[] {
    const processedText = this.stripWhitespace ? text.trim() : text;

    const tokenizer: Tokenizer = {
      overlap: this.overlap,
      tokensPerChunk: this.maxSize,
      // Chunks stay raw while splitting so window boundaries can be compared
      // against the source; whitespace is stripped once on the way out.
      decode: (tokens: number[]): string => this.tokenizer.decode(tokens),
      encode: (text: string): number[] =>
        Array.from(this.tokenizer.encode(text, this.allowedArray, this.disallowedArray)),
    };

    const splits = splitTextOnTokens({ text: processedText, tokenizer });

    return this.stripWhitespace ? splits.map(chunk => chunk.trim()) : splits;
  }

  static fromTikToken({
    encodingName = 'cl100k_base',
    modelName,
    options = {},
  }: {
    encodingName?: TiktokenEncoding;
    modelName?: TiktokenModel;
    options?: TokenChunkOptions;
  }): TokenTransformer {
    let tokenizer: Tiktoken;

    try {
      if (modelName) {
        tokenizer = encodingForModel(modelName);
      } else {
        tokenizer = getEncoding(encodingName);
      }
    } catch {
      throw new Error('Could not load tiktoken encoding. Please install it with `npm install js-tiktoken`.');
    }

    const tikTokenEncoder = (text: string): number => {
      const allowed =
        options.allowedSpecial === 'all' ? 'all' : options.allowedSpecial ? Array.from(options.allowedSpecial) : [];

      const disallowed =
        options.disallowedSpecial === 'all'
          ? 'all'
          : options.disallowedSpecial
            ? Array.from(options.disallowedSpecial)
            : [];

      return tokenizer.encode(text, allowed, disallowed).length;
    };

    return new TokenTransformer({
      encodingName,
      modelName,
      tokenizer,
      allowedSpecial: options.allowedSpecial,
      disallowedSpecial: options.disallowedSpecial,
      options: {
        ...options,
        lengthFunction: tikTokenEncoder,
      },
    });
  }
}
