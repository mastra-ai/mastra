import { Document } from '../schema';

import type { BaseChunkOptions } from '../types';

import type { Transformer } from './transformer';

/**
 * A split piece paired with the UTF-16 offset of its first character in the
 * original source text. It is internal to `@mastra/rag`: transformers are not
 * re-exported, so this does not change the public API.
 */
export interface LocatedChunk {
  text: string;
  startIndex: number;
}

export abstract class TextTransformer implements Transformer {
  protected maxSize: number;
  protected overlap: number;
  protected lengthFunction: (text: string) => number;
  protected separatorPosition?: 'start' | 'end';
  protected addStartIndex: boolean;
  protected stripWhitespace: boolean;

  constructor({
    maxSize = 4000,
    overlap = 200,
    lengthFunction = (text: string) => text.length,
    separatorPosition,
    addStartIndex = false,
    stripWhitespace = true,
  }: BaseChunkOptions) {
    if (overlap >= maxSize) {
      throw new Error(`Chunk overlap (${overlap}) must be smaller than chunk size (${maxSize}).`);
    }
    this.maxSize = maxSize;
    this.overlap = overlap;
    this.lengthFunction = lengthFunction;
    this.separatorPosition = separatorPosition;
    this.addStartIndex = addStartIndex;
    this.stripWhitespace = stripWhitespace;
  }

  setAddStartIndex(value: boolean): void {
    this.addStartIndex = value;
  }

  abstract splitText({ text }: { text: string }): string[];

  /**
   * Splits `text` into located pieces. The base implementation defers to
   * `splitText` and leaves every piece unlocated, so subclasses that cannot
   * normalize whitespace keep the original `indexOf` lookup in `createDocuments`.
   */
  protected splitTextWithStartIndexes({ text }: { text: string }): { text: string; startIndex?: number }[] {
    return this.splitText({ text }).map(chunk => ({ text: chunk }));
  }

  createDocuments(texts: string[], metadatas?: Record<string, any>[]): Document[] {
    const _metadatas = metadatas || Array(texts.length).fill({});
    const documents: Document[] = [];

    texts.forEach((text, i) => {
      let index = 0;
      let previousChunkLen = 0;
      let previousIndex = -1;

      this.splitTextWithStartIndexes({ text }).forEach(chunk => {
        const metadata = { ..._metadatas[i] };
        if (this.addStartIndex) {
          if (chunk.startIndex !== undefined) {
            // A splitter that normalized whitespace carries the original source offset of
            // the chunk's first retained piece, so it is never searched for again.
            metadata.startIndex = chunk.startIndex;
            index = chunk.startIndex;
            previousIndex = chunk.startIndex;
            previousChunkLen = chunk.text.length;
          } else {
            const offset = index + previousChunkLen - this.overlap;
            let found = text.indexOf(chunk.text, Math.max(0, offset));
            // A chunk starts after the previous chunk and never past its end, so a match
            // beyond that window is a later duplicate rather than this chunk's position.
            const lastPossibleStart = previousIndex + previousChunkLen;
            if (found === -1 || found > lastPossibleStart) {
              // overlap is measured by lengthFunction (e.g. tokens), not characters, so the
              // character offset can overshoot; retry from just after the previous chunk's start
              const retry = text.indexOf(chunk.text, previousIndex + 1);
              if (retry !== -1 && (found === -1 || retry <= lastPossibleStart)) {
                found = retry;
              }
            }
            metadata.startIndex = found;
            if (found !== -1) {
              index = found;
              previousIndex = found;
              previousChunkLen = chunk.text.length;
            }
          }
        }
        documents.push(
          new Document({
            text: chunk.text,
            metadata,
          }),
        );
      });
    });

    return documents;
  }

  splitDocuments(documents: Document[]): Document[] {
    const texts: string[] = [];
    const metadatas: Record<string, any>[] = [];
    for (const doc of documents) {
      texts.push(doc.text);
      metadatas.push(doc.metadata);
    }
    return this.createDocuments(texts, metadatas);
  }

  transformDocuments(documents: Document[]): Document[] {
    const texts: string[] = [];
    const metadatas: Record<string, any>[] = [];

    for (const doc of documents) {
      texts.push(doc.text);
      metadatas.push(doc.metadata);
    }

    return this.createDocuments(texts, metadatas);
  }

  protected joinDocs(docs: string[], separator: string): string | null {
    let text = docs.join(separator);
    if (this.stripWhitespace) {
      text = text.trim();
    }
    return text === '' ? null : text;
  }

  /**
   * Merges splits into chunks of at most `maxSize`, carrying each chunk's
   * `startIndex` from its first retained piece. `joiners[i]`, when given, is the
   * text placed before `splits[i]` when it is joined to a preceding piece;
   * otherwise `separator` is used for every piece.
   */
  protected mergeSplitsWithStartIndexes(splits: LocatedChunk[], separator: string, joiners?: string[]): LocatedChunk[] {
    const docs: LocatedChunk[] = [];
    let currentDoc: LocatedChunk[] = [];
    let currentJoiners: string[] = [];
    let total = 0;
    const lengthOf = (s: string | undefined) => (s ? this.lengthFunction(s) : 0);
    // Mirrors `joinDocs`: joins the pieces, then trims, reporting an empty result as
    // `null`. The start must point at the first retained source character: trimming only
    // removes a prefix of the joined text, but that text interleaves pieces with joiners
    // that do not correspond to the source characters they replaced (a run of blank lines
    // collapses to one separator), so the trimmed length is not a source offset.
    const join = (pieces: LocatedChunk[], pieceJoiners: string[]): LocatedChunk | null => {
      const raw = joiners
        ? pieces.map((piece, i) => (i === 0 ? piece.text : pieceJoiners[i] + piece.text)).join('')
        : pieces.map(piece => piece.text).join(separator);
      const leadingTrim = this.stripWhitespace ? raw.length - raw.trimStart().length : 0;
      const text = this.joinDocs([raw], '');
      if (text === null) return null;
      // Walk the pieces in joined order, consuming `leadingTrim` characters until the
      // first retained character is reached. Within the first piece that is simply the
      // trim length past its start, but once trimming crosses a joiner the following
      // piece's own offset is authoritative, so reconstructed separators never inflate the
      // coordinate.
      let remaining = leadingTrim;
      let startIndex = pieces[0]!.startIndex;
      for (let i = 0; i < pieces.length; i++) {
        const piece = pieces[i]!;
        if (i > 0) {
          const connector = joiners ? pieceJoiners[i]! : separator;
          if (remaining < connector.length) {
            // The first retained character is inside this connector, so it sits that many
            // characters past the end of the preceding piece's literal source text.
            const previous = pieces[i - 1]!;
            startIndex = previous.startIndex + previous.text.length + remaining;
            remaining = 0;
            break;
          }
          remaining -= connector.length;
        }
        if (remaining < piece.text.length) {
          startIndex = piece.startIndex + remaining;
          remaining = 0;
          break;
        }
        remaining -= piece.text.length;
      }
      return { text, startIndex };
    };

    splits.forEach((d, index) => {
      const len = this.lengthFunction(d.text);
      const joiner = joiners ? (joiners[index] ?? separator) : separator;
      const separatorLen = lengthOf(joiner);

      if (total + len + (currentDoc.length > 0 ? separatorLen : 0) > this.maxSize) {
        if (total > this.maxSize) {
          console.warn(`Created a chunk of size ${total}, which is longer than the specified ${this.maxSize}`);
        }

        if (currentDoc.length > 0) {
          const doc = join(currentDoc, currentJoiners);
          if (doc !== null) {
            docs.push(doc);
          }

          // Handle overlap: keep enough content from the end of current chunk
          if (this.overlap > 0) {
            const overlapContent: LocatedChunk[] = [];
            const overlapJoiners: string[] = [];
            let overlapSize = 0;

            // Work backwards through currentDoc until we have enough overlap
            for (let i = currentDoc.length - 1; i >= 0; i--) {
              const piece = currentDoc[i]!;
              const pieceLen = this.lengthFunction(piece.text);
              const connectorLen = overlapContent.length > 0 ? lengthOf(currentJoiners[i + 1]) : 0;

              if (overlapSize + pieceLen + connectorLen > this.overlap) {
                break;
              }

              overlapContent.unshift(piece);
              overlapJoiners.unshift(currentJoiners[i]!);
              overlapSize += pieceLen + connectorLen;
            }

            // Drop from the front of the overlap window until the incoming
            // split fits under maxSize, so the next chunk never exceeds it.
            while (overlapContent.length > 0 && overlapSize + len + separatorLen > this.maxSize) {
              const removed = overlapContent.shift()!;
              overlapJoiners.shift();
              const removedLen = this.lengthFunction(removed.text);
              overlapSize -= removedLen + (overlapContent.length > 0 ? lengthOf(overlapJoiners[0]) : 0);
            }

            currentDoc = overlapContent;
            currentJoiners = overlapJoiners;
            total = overlapSize;
          } else {
            currentDoc = [];
            currentJoiners = [];
            total = 0;
          }
        }
      }

      currentDoc.push(d);
      currentJoiners.push(joiner);
      total += len + (currentDoc.length > 1 ? separatorLen : 0);
    });

    if (currentDoc.length > 0) {
      const doc = join(currentDoc, currentJoiners);
      if (doc !== null) {
        docs.push(doc);
      }
    }

    return docs;
  }

  /**
   * String-returning wrapper over {@link mergeSplitsWithStartIndexes} for
   * subclasses that do not carry source offsets.
   */
  protected mergeSplits(splits: string[], separator: string, joiners?: string[]): string[] {
    return this.mergeSplitsWithStartIndexes(
      splits.map(text => ({ text, startIndex: 0 })),
      separator,
      joiners,
    ).map(chunk => chunk.text);
  }
}
