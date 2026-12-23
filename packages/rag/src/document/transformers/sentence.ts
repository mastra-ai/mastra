import type { SentenceChunkOptions } from '../types';
import { TextTransformer } from './text';
import type { LocatedChunk } from './text';

// Sticky patterns, matched at an index of the full text so no remainder is sliced off.
const NEXT_START_AFTER_WHITESPACE = /\s+[\p{Lu}\p{Lt}\p{Lo}]/uy;
const NEXT_START = /\s*[\p{Lu}\p{Lt}\p{Lo}]/uy;
const COLON_LIST_NEXT_ITEM = /\s*\S+\s+\d+\.\s/y;

const isWhitespace = (char: string | undefined) => char !== undefined && /\s/.test(char);
const isAsciiDigit = (char: string | undefined) => char !== undefined && char >= '0' && char <= '9';

export class SentenceTransformer extends TextTransformer {
  protected minSize: number;
  protected maxSize: number;
  protected targetSize: number;
  protected sentenceEnders: string[];
  protected fallbackToWords: boolean;
  protected fallbackToCharacters: boolean;

  constructor(options: SentenceChunkOptions) {
    // Ensure overlap doesn't exceed maxSize for parent validation
    const parentOverlap = Math.min(options.overlap ?? 0, options.maxSize - 1);

    const baseOptions = {
      ...options,
      overlap: parentOverlap, // Use adjusted overlap for parent
    };

    super(baseOptions);

    this.maxSize = options.maxSize;
    this.minSize = options.minSize ?? 50;
    this.targetSize = options.targetSize ?? Math.floor(options.maxSize * 0.8);
    this.sentenceEnders = options.sentenceEnders ?? ['.', '!', '?'];
    this.fallbackToWords = options.fallbackToWords ?? true;
    this.fallbackToCharacters = options.fallbackToCharacters ?? true;

    // Override with original overlap for our sentence logic
    this.overlap = options.overlap ?? 0;
  }

  private detectSentenceBoundaries(text: string): LocatedChunk[] {
    if (!text) return [];

    const sentences: LocatedChunk[] = [];
    // Only whitespace follows this index, so an ender at or past it always ends a sentence.
    const contentEnd = text.trimEnd().length;
    // Index in `text` where the current raw (untrimmed) sentence begins.
    let sentenceStart = 0;
    // Whether the current sentence already contains a bare-number list marker (`1. `).
    // Tracked during this forward scan so the boundary predicate never searches the
    // sentence again.
    let hasListMarker = false;

    const pushSentence = (end: number) => {
      const raw = text.slice(sentenceStart, end);
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        // Offsets are absolute UTF-16 positions: the raw start plus the whitespace
        // that trimming removed from the front.
        const leading = raw.length - raw.trimStart().length;
        sentences.push({ text: trimmed, startIndex: sentenceStart + leading });
      }
    };

    for (let i = 0; i < text.length; i++) {
      const char = text[i]!;
      if (!this.sentenceEnders.includes(char)) continue;

      if (this.isRealSentenceBoundary(text, i, sentenceStart, contentEnd, hasListMarker, char)) {
        pushSentence(i + 1);
        sentenceStart = i + 1;
        hasListMarker = false;
      } else if (char === '.' && !hasListMarker) {
        hasListMarker = this.endsListMarker(text, i, sentenceStart);
      }
    }

    pushSentence(text.length);

    return sentences;
  }

  /**
   * Whether the period at `end` closes a bare-number token (`12.`) that starts the sentence
   * or follows whitespace, and is itself followed by whitespace.
   */
  private endsListMarker(text: string, end: number, sentenceStart: number): boolean {
    if (!isWhitespace(text[end + 1])) return false;
    let start = end;
    while (start > sentenceStart && isAsciiDigit(text[start - 1])) start--;
    return start < end && (start === sentenceStart || isWhitespace(text[start - 1]));
  }

  /**
   * Decides whether the ender at `index` ends the sentence that began at `sentenceStart`.
   * Only the tokens next to the ender are inspected, so each call costs the length of the
   * final token and its preceding whitespace rather than the whole sentence.
   */
  private isRealSentenceBoundary(
    text: string,
    index: number,
    sentenceStart: number,
    contentEnd: number,
    hasEarlierMarker: boolean,
    ender: string,
  ): boolean {
    if (index + 1 >= contentEnd) {
      return true;
    }

    // ASCII enders only end a sentence when the next sentence starts with an uppercase
    // or caseless letter after whitespace. Configured non-ASCII enders (CJK, Indic, ...)
    // do not require that whitespace, so the gap is optional for them.
    const nextStart = this.isAsciiEnder(ender) ? NEXT_START_AFTER_WHITESPACE : NEXT_START;
    nextStart.lastIndex = index + 1;
    if (!nextStart.test(text)) {
      return false;
    }

    // Question and exclamation marks (and configured Unicode enders) are unambiguous
    // boundaries. Only periods are ambiguous with abbreviations, initials and list markers.
    if (ender !== '.') {
      return true;
    }

    // The final token runs back from the period to the preceding whitespace. A period only
    // gets here when whitespace follows it, so each token is scanned at most once.
    let wordStart = index;
    while (wordStart > sentenceStart && !isWhitespace(text[wordStart - 1])) wordStart--;
    const baseWord = text.slice(wordStart, index);

    if (!/^\d+$/.test(baseWord)) {
      return !this.isCommonAbbreviation(baseWord);
    }

    // A bare integer ending in a period is a numbered-list marker (not a sentence-final
    // number) when one of these holds:
    //  - it opens the sentence (`5. Fifth`);
    //  - it follows a configured ender;
    //  - it starts a line (`\n2. Second`);
    //  - an earlier bare-number marker already appears in the sentence
    //    (`1. First 2. Second`);
    //  - it opens a colon-introduced numbered list whose next item follows immediately
    //    (`Steps: 1. Open 2. Edit`).
    // The colon lookahead is value-independent and bounded to the token that follows, so it
    // never depends on the number's value or reaches a later, unrelated list: a colon-labelled
    // value (`Result: 5. The score was 6. Done.`) and the same prose with `1.`/`2.`
    // (`Result: 1. The score was 2. Done.`) both keep their sentence boundaries.
    let previousEnd = wordStart - 1;
    let startsLine = false;
    while (previousEnd >= sentenceStart && isWhitespace(text[previousEnd])) {
      if (text[previousEnd] === '\n') startsLine = true;
      previousEnd--;
    }
    const opensSentence = previousEnd < sentenceStart;
    const previousChar = text[previousEnd]!;
    let startsColonList = false;
    if (!opensSentence && previousChar === ':') {
      COLON_LIST_NEXT_ITEM.lastIndex = index + 1;
      startsColonList = COLON_LIST_NEXT_ITEM.test(text);
    }
    const isListMarker =
      opensSentence || this.sentenceEnders.includes(previousChar) || startsLine || hasEarlierMarker || startsColonList;

    return !this.isCommonAbbreviation(baseWord, isListMarker);
  }

  private isAsciiEnder(ender: string): boolean {
    return ender.length === 1 && ender.charCodeAt(0) < 128;
  }

  private isCommonAbbreviation(word: string, isListMarker = false): boolean {
    // Common titles
    const titles = ['Dr', 'Mr', 'Mrs', 'Ms', 'Prof', 'Sr', 'Jr'];
    if (titles.includes(word)) {
      return true;
    }

    // Multi-character abbreviations with periods (U.S.A., a.m., p.m., etc.), including
    // non-ASCII letters so initials like `И.И.` are recognized too.
    if (/^\p{Lu}(\.\p{Lu})*$/u.test(word) || /^\p{Ll}(\.\p{Ll})*$/u.test(word)) {
      return true;
    }

    // Single uppercase letters (initials), Unicode-aware so `И.` or `É.` are kept with
    // the following name just like `J.`.
    if (/^\p{Lu}$/u.test(word)) {
      return true;
    }

    // Numbers (versions, decimals): a bare integer is only an abbreviation in a numbered
    // list context, so sentence-final numbers can end a sentence.
    if (/^\d+$/.test(word)) {
      return isListMarker;
    }

    // Time abbreviations
    if (/^[ap]\.?m$/i.test(word)) {
      return true;
    }

    return false;
  }

  /**
   * Group sentences into chunks with integrated overlap processing
   */
  private groupSentencesIntoChunks(sentences: LocatedChunk[]): LocatedChunk[] {
    const chunks: LocatedChunk[] = [];
    let currentChunk: LocatedChunk[] = [];
    let currentSize = 0;
    // Number of leading sentences in currentChunk carried over as overlap from the previous chunk
    let carriedCount = 0;

    const separator = ' ';
    const sepLength = this.lengthFunction(separator);

    // A chunk keeps the offset of its first retained sentence; joining only
    // normalizes the separators between sentences, never the start.
    const emit = (pieces: LocatedChunk[]) => {
      chunks.push({ text: pieces.map(piece => piece.text).join(separator), startIndex: pieces[0]!.startIndex });
    };

    for (const sentence of sentences) {
      const sentenceLength = this.lengthFunction(sentence.text);

      // Handle oversized sentences with fallback strategies
      if (sentenceLength > this.maxSize) {
        if (currentChunk.length > carriedCount) {
          emit(currentChunk);
        }
        currentChunk = [];
        currentSize = 0;
        carriedCount = 0;

        const fallbackChunks = this.handleOversizedSentence(sentence);
        chunks.push(...fallbackChunks);
        continue;
      }

      // If adding this sentence would exceed maxSize, finalize current chunk
      if (currentChunk.length > 0 && currentSize + sepLength + sentenceLength > this.maxSize) {
        if (currentChunk.length > carriedCount) {
          emit(currentChunk);
        }

        const overlapSentences = this.calculateSentenceOverlap(currentChunk);
        // Trim overlap from the front until the incoming sentence fits
        let overlapSize = this.calculateChunkSize(overlapSentences);
        let start = 0;
        while (start < overlapSentences.length && overlapSize + sepLength + sentenceLength > this.maxSize) {
          overlapSize -= this.lengthFunction(overlapSentences[start]!.text);
          if (start < overlapSentences.length - 1) overlapSize -= sepLength;
          start++;
        }
        currentChunk = overlapSentences.slice(start);
        carriedCount = currentChunk.length;
        currentSize = currentChunk.length > 0 ? overlapSize : 0;
      }

      currentSize += sentenceLength + (currentChunk.length > 0 ? sepLength : 0);
      currentChunk.push(sentence);

      // If we've reached our target size, consider finalizing the chunk
      if (currentSize >= this.targetSize) {
        emit(currentChunk);

        currentChunk = this.calculateSentenceOverlap(currentChunk);
        carriedCount = currentChunk.length;
        currentSize = this.calculateChunkSize(currentChunk);
      }
    }

    if (currentChunk.length > carriedCount) {
      emit(currentChunk);
    }

    return chunks;
  }

  /**
   * Handle oversized sentences with fallback strategies
   */
  private handleOversizedSentence(sentence: LocatedChunk): LocatedChunk[] {
    // First fallback
    if (this.fallbackToWords) {
      const wordChunks = this.splitSentenceIntoWords(sentence);
      if (wordChunks.length > 1) {
        return wordChunks;
      }
    }

    // Second fallback
    if (this.fallbackToCharacters) {
      return this.splitSentenceIntoCharacters(sentence.text, sentence.startIndex);
    }

    // Last resort
    console.warn(
      `Sentence exceeds maxSize (${this.maxSize}) and fallbacks are disabled: "${sentence.text.substring(0, 50)}..."`,
    );
    return [sentence];
  }

  private splitSentenceIntoWords(sentence: LocatedChunk): LocatedChunk[] {
    // Record each word's offset inside the sentence so fallback chunks keep
    // absolute source positions.
    const words: LocatedChunk[] = [];
    for (const match of sentence.text.matchAll(/\S+/g)) {
      words.push({ text: match[0], startIndex: sentence.startIndex + (match.index ?? 0) });
    }

    const chunks: LocatedChunk[] = [];
    let currentChunk: LocatedChunk[] = [];

    const joinWords = (pieces: LocatedChunk[]): LocatedChunk => ({
      text: pieces.map(piece => piece.text).join(' '),
      startIndex: pieces[0]!.startIndex,
    });

    for (const word of words) {
      const testChunk =
        currentChunk.length > 0 ? `${currentChunk.map(piece => piece.text).join(' ')} ${word.text}` : word.text;

      if (this.lengthFunction(testChunk) <= this.maxSize) {
        currentChunk.push(word);
      } else {
        if (currentChunk.length > 0) {
          chunks.push(joinWords(currentChunk));
          currentChunk = [];
        }

        if (this.lengthFunction(word.text) > this.maxSize) {
          if (this.fallbackToCharacters) {
            chunks.push(...this.splitSentenceIntoCharacters(word.text, word.startIndex));
          } else {
            chunks.push(word);
          }
        } else {
          currentChunk.push(word);
        }
      }
    }

    if (currentChunk.length > 0) {
      chunks.push(joinWords(currentChunk));
    }

    return chunks;
  }

  private splitSentenceIntoCharacters(text: string, baseIndex: number): LocatedChunk[] {
    const chunks: LocatedChunk[] = [];
    let currentText = '';
    let currentStart = baseIndex;
    let offset = 0;

    for (const char of text) {
      if (this.lengthFunction(currentText + char) <= this.maxSize) {
        currentText += char;
      } else {
        if (currentText) {
          chunks.push({ text: currentText, startIndex: currentStart });
        }
        currentText = char;
        currentStart = baseIndex + offset;
      }
      offset += char.length;
    }

    if (currentText) {
      chunks.push({ text: currentText, startIndex: currentStart });
    }

    return chunks;
  }

  private calculateSentenceOverlap(currentChunk: LocatedChunk[]): LocatedChunk[] {
    if (this.overlap === 0 || currentChunk.length === 0) {
      return [];
    }

    const overlapSentences: LocatedChunk[] = [];
    let overlapSize = 0;
    const separator = ' ';

    // Work backwards through sentences to build overlap
    for (let i = currentChunk.length - 1; i >= 0; i--) {
      const sentence = currentChunk[i];
      if (!sentence) continue;

      const sentenceLength = this.lengthFunction(sentence.text);
      const separatorLength = overlapSentences.length > 0 ? this.lengthFunction(separator) : 0;

      if (overlapSize + sentenceLength + separatorLength > this.overlap) {
        break;
      }

      overlapSentences.unshift(sentence);
      overlapSize += sentenceLength + separatorLength;
    }

    return overlapSentences;
  }

  private calculateChunkSize(sentences: LocatedChunk[]): number {
    if (!sentences || sentences.length === 0) {
      return 0;
    }

    let totalSize = 0;
    const separator = ' ';

    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i]!;
      totalSize += this.lengthFunction(sentence.text);

      // Add separator length for all but the last sentence
      if (i < sentences.length - 1) {
        totalSize += this.lengthFunction(separator);
      }
    }

    return totalSize;
  }

  protected splitTextWithStartIndexes({ text }: { text: string }): LocatedChunk[] {
    if (!text) return [];

    const sentences = this.detectSentenceBoundaries(text);

    const chunks = this.groupSentencesIntoChunks(sentences);

    return chunks.filter(chunk => chunk.text.trim().length > 0);
  }

  splitText({ text }: { text: string }): string[] {
    return this.splitTextWithStartIndexes({ text }).map(chunk => chunk.text);
  }
}
