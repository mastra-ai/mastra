import { Language } from '../types';
import type { BaseChunkOptions, CharacterChunkOptions, RecursiveChunkOptions } from '../types';

import { TextTransformer } from './text';
import type { LocatedChunk } from './text';

function splitTextWithRegexWithStartIndexes(
  text: string,
  separator: string,
  separatorPosition?: 'start' | 'end',
): LocatedChunk[] {
  if (!separator) {
    // Split by code point, not UTF-16 code unit, so a chunk never ends inside a
    // surrogate pair (emoji, supplementary-plane CJK) and leaves a lone surrogate.
    const located: LocatedChunk[] = [];
    let index = 0;
    for (const codePoint of text) {
      located.push({ text: codePoint, startIndex: index });
      index += codePoint.length;
    }
    return located;
  }

  if (!text) {
    return [];
  }

  // Slice at full-match boundaries instead of using String.split, which would
  // inject the pattern's capture groups (or undefined for unmatched ones) into the output.
  const result: LocatedChunk[] = [];
  let lastIndex = 0;
  let pendingSeparator = '';
  // Start of the text currently held in `pendingSeparator` (separatorPosition: 'start').
  let pendingStart = 0;

  for (const match of text.matchAll(new RegExp(separator, 'g'))) {
    const matched = match[0];
    const piece = text.slice(lastIndex, match.index);

    if (separatorPosition === 'end') {
      // The matched separator is appended to the piece, so it starts at `lastIndex`.
      result.push({ text: piece + matched, startIndex: lastIndex });
    } else if (separatorPosition === 'start') {
      // This piece begins with the previous match's separator, at `pendingStart`.
      result.push({ text: pendingSeparator + piece, startIndex: pendingStart });
      pendingSeparator = matched;
      pendingStart = match.index;
    } else {
      result.push({ text: piece, startIndex: lastIndex });
    }

    lastIndex = match.index + matched.length;
  }

  const tail = text.slice(lastIndex);
  result.push({
    text: separatorPosition === 'start' ? pendingSeparator + tail : tail,
    startIndex: separatorPosition === 'start' ? pendingStart : lastIndex,
  });

  return result.filter(chunk => chunk.text !== '');
}

function splitTextWithRegex(text: string, separator: string, separatorPosition?: 'start' | 'end'): string[] {
  return splitTextWithRegexWithStartIndexes(text, separator, separatorPosition).map(chunk => chunk.text);
}

/**
 * Splits `text` on a regex `separator` and records the text each match consumed.
 * `joiners[i]` is the original text that preceded `splits[i]`, so merged chunks can
 * be rejoined with what was actually in the document rather than the pattern source.
 * Each split also carries the offset of its first character in `text`.
 */
function splitTextWithMatchedSeparators(
  text: string,
  separator: string,
): { splits: LocatedChunk[]; joiners: string[] } {
  const splits: LocatedChunk[] = [];
  const joiners: string[] = [];
  let pending = '';
  let lastIndex = 0;

  const push = (piece: string, startIndex: number) => {
    if (piece !== '') {
      splits.push({ text: piece, startIndex });
      joiners.push(pending);
      pending = '';
    }
  };

  for (const match of text.matchAll(new RegExp(separator, 'g'))) {
    if (match[0] === '' && (match.index === 0 || match.index === text.length)) continue;
    push(text.slice(lastIndex, match.index), lastIndex);
    pending += match[0];
    lastIndex = match.index + match[0].length;
  }
  push(text.slice(lastIndex), lastIndex);

  return { splits, joiners };
}

export class CharacterTransformer extends TextTransformer {
  protected separator: string;
  protected isSeparatorRegex: boolean;

  constructor({ separator = '\n\n', isSeparatorRegex = false, ...baseOptions }: CharacterChunkOptions = {}) {
    super(baseOptions);
    this.separator = separator;
    this.isSeparatorRegex = isSeparatorRegex;
  }

  splitText({ text }: { text: string }): string[] {
    // First, split the text into initial chunks
    const separator = this.isSeparatorRegex ? this.separator : this.separator.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const initialSplits = splitTextWithRegex(text, separator, this.separatorPosition);

    // If length of any split is greater than chunk size, perform additional splitting
    const chunks: string[] = [];
    for (const split of initialSplits) {
      if (this.lengthFunction(split) <= this.maxSize) {
        chunks.push(split);
      } else {
        // If a single split is too large, split it further with overlap
        const subChunks = this.__splitChunk(split);
        chunks.push(...subChunks);
      }
    }

    return chunks;
  }

  private __splitChunk(text: string): string[] {
    const chunks: string[] = [];
    const codePointBoundaries = [0];

    // String offsets use UTF-16 code units. Record the offsets between complete
    // Unicode code points so chunking never starts or ends inside a surrogate pair.
    for (const codePoint of text) {
      codePointBoundaries.push(codePointBoundaries[codePointBoundaries.length - 1]! + codePoint.length);
    }

    const finalBoundaryIndex = codePointBoundaries.length - 1;
    let currentBoundaryIndex = 0;

    while (currentBoundaryIndex < finalBoundaryIndex) {
      let chunkEndBoundaryIndex = currentBoundaryIndex;

      // Build chunk up to max size
      while (
        chunkEndBoundaryIndex < finalBoundaryIndex &&
        this.lengthFunction(
          text.slice(codePointBoundaries[currentBoundaryIndex], codePointBoundaries[chunkEndBoundaryIndex + 1]),
        ) <= this.maxSize
      ) {
        chunkEndBoundaryIndex++;
      }

      // Preserve a code point that is larger than maxSize as one oversized
      // chunk instead of emitting an empty chunk and silently skipping it.
      if (chunkEndBoundaryIndex === currentBoundaryIndex) {
        chunkEndBoundaryIndex++;
      }

      const chunkEnd = codePointBoundaries[chunkEndBoundaryIndex]!;
      const currentChunk = text.slice(codePointBoundaries[currentBoundaryIndex], chunkEnd);
      chunks.push(currentChunk);

      // If we're at the end, break to avoid tiny chunks
      if (chunkEndBoundaryIndex >= finalBoundaryIndex) break;

      // Find the largest complete-code-point suffix that fits the requested
      // overlap in lengthFunction units.
      let nextBoundaryIndex = chunkEndBoundaryIndex;
      while (
        this.overlap > 0 &&
        nextBoundaryIndex > currentBoundaryIndex &&
        this.lengthFunction(text.slice(codePointBoundaries[nextBoundaryIndex - 1], chunkEnd)) <= this.overlap
      ) {
        nextBoundaryIndex--;
      }

      // Always advance even if a custom length function reports zero or the
      // requested overlap covers the entire chunk.
      currentBoundaryIndex = Math.max(currentBoundaryIndex + 1, nextBoundaryIndex);
    }

    return chunks;
  }
}

export class RecursiveCharacterTransformer extends TextTransformer {
  protected separators: string[];
  protected isSeparatorRegex: boolean;

  constructor({ separators, isSeparatorRegex = false, language, ...baseOptions }: RecursiveChunkOptions = {}) {
    super(baseOptions);
    this.separators = separators || ['\n\n', '\n', ' ', ''];
    this.isSeparatorRegex = isSeparatorRegex;
  }

  private _splitTextWithStartIndexes(text: string, separators: string[], baseOffset: number): LocatedChunk[] {
    const finalChunks: LocatedChunk[] = [];

    let separator = separators?.[separators.length - 1]!;
    let newSeparators: string[] = [];

    for (let i = 0; i < separators.length; i++) {
      const s = separators[i]!;
      const _separator = this.isSeparatorRegex ? s : s?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

      if (s === '') {
        separator = s;
        break;
      }

      if (new RegExp(_separator).test(text)) {
        separator = s;
        newSeparators = separators.slice(i + 1);
        break;
      }
    }

    const _separator = this.isSeparatorRegex ? separator : separator?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // Regex separators are rejoined with the text each match consumed, since the
    // pattern source (e.g. `\n#{1,6} `) is not the text that was in the document.
    const useMatchedSeparators = this.isSeparatorRegex && !this.separatorPosition && !!_separator;
    const { splits, joiners } = useMatchedSeparators
      ? splitTextWithMatchedSeparators(text, _separator)
      : { splits: splitTextWithRegexWithStartIndexes(text, _separator, this.separatorPosition), joiners: undefined };

    const goodSplits: LocatedChunk[] = [];
    const goodJoiners: string[] = [];
    const mergeSeparator = this.separatorPosition ? '' : separator;
    const merge = () => this.mergeSplitsWithStartIndexes(goodSplits, mergeSeparator, joiners ? goodJoiners : undefined);

    splits.forEach((s, index) => {
      // Splitter offsets are relative to `text`; rebase them against the source.
      const located: LocatedChunk = { text: s.text, startIndex: baseOffset + s.startIndex };
      if (this.lengthFunction(s.text) < this.maxSize) {
        goodSplits.push(located);
        goodJoiners.push(joiners?.[index] ?? '');
      } else {
        if (goodSplits.length > 0) {
          finalChunks.push(...merge());
          goodSplits.length = 0;
          goodJoiners.length = 0;
        }
        if (newSeparators.length === 0) {
          finalChunks.push(located);
        } else {
          // Recurse with the oversized piece's absolute start; the nested chunks come
          // back already rebased, so they must not be shifted again.
          finalChunks.push(...this._splitTextWithStartIndexes(s.text, newSeparators, located.startIndex));
        }
      }
    });

    if (goodSplits.length > 0) {
      finalChunks.push(...merge());
    }

    return finalChunks;
  }

  private _splitText(text: string, separators: string[]): string[] {
    return this._splitTextWithStartIndexes(text, separators, 0).map(chunk => chunk.text);
  }

  protected splitTextWithStartIndexes({ text }: { text: string }): LocatedChunk[] {
    return this._splitTextWithStartIndexes(text, this.separators, 0);
  }

  splitText({ text }: { text: string }): string[] {
    return this._splitText(text, this.separators);
  }

  static fromLanguage(language: Language, options: BaseChunkOptions = {}): RecursiveCharacterTransformer {
    const separators = RecursiveCharacterTransformer.getSeparatorsForLanguage(language);
    return new RecursiveCharacterTransformer({
      ...options,
      separators,
      isSeparatorRegex: true,
      language,
    });
  }

  static getSeparatorsForLanguage(language: Language): string[] {
    switch (language) {
      case Language.MARKDOWN:
        return [
          // First, try to split along Markdown headings (starting with level 2)
          '\n#{1,6} ',
          // End of code block
          '```\n',
          // Horizontal lines
          '\n\\*\\*\\*+\n',
          '\n---+\n',
          '\n___+\n',
          // Note that this splitter doesn't handle horizontal lines defined
          // by *three or more* of ***, ---, or ___, but this is not handled
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.CPP:
      case Language.C:
        return [
          '\nclass ',
          '\nvoid ',
          '\nint ',
          '\nfloat ',
          '\ndouble ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\nswitch ',
          '\ncase ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.TS:
        return [
          '\nenum ',
          '\ninterface ',
          '\nnamespace ',
          '\ntype ',
          '\nclass ',
          '\nfunction ',
          '\nconst ',
          '\nlet ',
          '\nvar ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\nswitch ',
          '\ncase ',
          '\ndefault ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.LATEX:
        return [
          '\\\\part\\*?\\{',
          '\\\\chapter\\*?\\{',
          '\\\\section\\*?\\{',
          '\\\\subsection\\*?\\{',
          '\\\\subsubsection\\*?\\{',
          '\\\\begin\\{.*?\\}',
          '\\\\end\\{.*?\\}',
          '\\\\[a-zA-Z]+\\{.*?\\}',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.PHP:
        return [
          '\\nnamespace ',
          '\\nuse ',
          '\\nclass ',
          '\\ninterface ',
          '\\ntrait ',
          '\\nfunction ',
          '\\npublic ',
          '\\nprivate ',
          '\\nprotected ',
          '\\nif ',
          '\\nforeach ',
          '\\nfor ',
          '\\nwhile ',
          '\\nswitch ',
          '\\ncase ',
          '\\n\\n',
          '\\n',
          ' ',
          '',
        ];
      case Language.GO:
        return [
          '\npackage ',
          '\nimport ',
          '\nfunc ',
          '\ntype ',
          '\nstruct ',
          '\ninterface ',
          '\nconst ',
          '\nvar ',
          '\nif ',
          '\nfor ',
          '\nswitch ',
          '\ncase ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.JAVA:
      case Language.SCALA:
        return [
          '\npackage ',
          '\nimport ',
          '\nclass ',
          '\ninterface ',
          '\nenum ',
          '\npublic ',
          '\nprotected ',
          '\nprivate ',
          '\nstatic ',
          '\nvoid ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\nswitch ',
          '\ncase ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.KOTLIN:
        return [
          '\npackage ',
          '\nimport ',
          '\nclass ',
          '\ninterface ',
          '\nfun ',
          '\nval ',
          '\nvar ',
          '\nobject ',
          '\ncompanion ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\nwhen ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.JS:
        return [
          '\nclass ',
          '\nfunction ',
          '\nconst ',
          '\nlet ',
          '\nvar ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\nswitch ',
          '\ncase ',
          '\ndefault ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.PYTHON:
        return [
          '\nclass ',
          '\ndef ',
          '\n\tdef ',
          '\n\t\tdef ',
          '\nasync def ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\ntry ',
          '\nexcept ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.RUBY:
        return [
          '\nmodule ',
          '\nclass ',
          '\ndef ',
          '\nif ',
          '\nunless ',
          '\nwhile ',
          '\nfor ',
          '\nbegin ',
          '\nrescue ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.RUST:
        return [
          '\nmod ',
          '\nuse ',
          '\nfn ',
          '\nstruct ',
          '\nenum ',
          '\nimpl ',
          '\ntrait ',
          '\nconst ',
          '\nlet ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\nmatch ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.SWIFT:
        return [
          '\nimport ',
          '\nclass ',
          '\nstruct ',
          '\nenum ',
          '\nprotocol ',
          '\nfunc ',
          '\nvar ',
          '\nlet ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\nswitch ',
          '\ncase ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.HTML:
        return [
          '<body',
          '<div',
          '<p',
          '<br',
          '<li',
          '<h1',
          '<h2',
          '<h3',
          '<h4',
          '<h5',
          '<h6',
          '<span',
          '<table',
          '<tr',
          '<td',
          '<th',
          '<ul',
          '<ol',
          '<header',
          '<footer',
          '<nav',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.SOL:
        return [
          '\npragma ',
          '\nimport ',
          '\ncontract ',
          '\ninterface ',
          '\nlibrary ',
          '\nfunction ',
          '\nevent ',
          '\nmodifier ',
          '\nerror ',
          '\nstruct ',
          '\nenum ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.CSHARP:
        return [
          '\nnamespace ',
          '\nusing ',
          '\nclass ',
          '\ninterface ',
          '\nstruct ',
          '\nenum ',
          '\npublic ',
          '\nprivate ',
          '\nprotected ',
          '\ninternal ',
          '\nvoid ',
          '\nif ',
          '\nfor ',
          '\nwhile ',
          '\nswitch ',
          '\ncase ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.COBOL:
        return [
          '\nIDENTIFICATION DIVISION',
          '\nENVIRONMENT DIVISION',
          '\nDATA DIVISION',
          '\nPROCEDURE DIVISION',
          '\nWORKING-STORAGE SECTION',
          '\nPERFORM ',
          '\nIF ',
          '\nEVALUATE ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.LUA:
        return ['\nfunction ', '\nlocal function ', '\nif ', '\nfor ', '\nwhile ', '\nrepeat ', '\n\n', '\n', ' ', ''];
      case Language.PERL:
        return [
          '\nsub ',
          '\npackage ',
          '\nuse ',
          '\nmy ',
          '\nour ',
          '\nif ',
          '\nunless ',
          '\nwhile ',
          '\nfor ',
          '\nforeach ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.HASKELL:
        return [
          '\nmodule ',
          '\nimport ',
          '\ndata ',
          '\ntype ',
          '\nnewtype ',
          '\nclass ',
          '\ninstance ',
          '\nwhere ',
          '\nlet ',
          '\nif ',
          '\ncase ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.ELIXIR:
        return [
          '\ndefmodule ',
          '\ndefprotocol ',
          '\ndefimpl ',
          '\ndef ',
          '\ndefp ',
          '\ndefmacro ',
          '\nif ',
          '\ncase ',
          '\ncond ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.POWERSHELL:
        return [
          '\nfunction ',
          '\nfilter ',
          '\nparam ',
          '\nif ',
          '\nforeach ',
          '\nfor ',
          '\nwhile ',
          '\nswitch ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.PROTO:
        return [
          '\nsyntax ',
          '\npackage ',
          '\nimport ',
          '\nmessage ',
          '\nservice ',
          '\nenum ',
          '\nrpc ',
          '\n\n',
          '\n',
          ' ',
          '',
        ];
      case Language.RST:
        return ['\n=+\n', '\n-+\n', '\n\\*+\n', '\n\\.\\. ', '\n\n', '\n', ' ', ''];
      default:
        throw new Error(`Language ${language} is not supported! Please choose from ${Object.values(Language)}`);
    }
  }
}
