import { paint } from '../components/style.js';
import type { Theme } from '../theme.js';

type Role = keyof Theme['syntax'];

export interface Language {
  /** Starts a comment that runs to the end of the line. */
  comment?: RegExp;
  keywords: Set<string>;
  /** Keywords after which the next word is the name being defined. */
  defines: Set<string>;
}

const words = (list: string) => new Set(list.split(' '));

const script: Language = {
  comment: /\/\/.*/y,
  keywords: words(
    'abstract as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in instanceof interface let new of private protected public readonly return satisfies set static super switch this throw try type typeof var void while with yield',
  ),
  defines: words('class function interface type enum const let var'),
};

const languages: Record<string, Language> = {
  ts: script,
  tsx: script,
  js: script,
  jsx: script,
  mjs: script,
  cjs: script,
  mts: script,
  cts: script,
  json: { keywords: new Set(), defines: new Set() },
  py: {
    comment: /#.*/y,
    keywords: words(
      'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield',
    ),
    defines: words('def class'),
  },
  rs: {
    comment: /\/\/.*/y,
    keywords: words(
      'as async await break const continue crate else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while',
    ),
    defines: words('fn struct enum trait type mod'),
  },
  go: {
    comment: /\/\/.*/y,
    keywords: words(
      'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
    ),
    defines: words('func type'),
  },
  sh: {
    comment: /#.*/y,
    keywords: words('if then else elif fi for while do done case esac in function return local export'),
    defines: words('function'),
  },
  lua: {
    comment: /--.*/y,
    keywords: words('and break do else elseif end for function goto if in local not or repeat return then until while'),
    defines: words('function'),
  },
  yaml: { comment: /#.*/y, keywords: new Set(), defines: new Set() },
};
languages.bash = languages.sh!;
languages.zsh = languages.sh!;
languages.yml = languages.yaml!;

const literals = words('true false null undefined None True False nil NaN Infinity');

const STRING = /(["'`])(?:\\.|(?!\1).)*\1?/y;
const NUMBER = /\b(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?n?)\b/y;
const WORD = /[A-Za-z_$][\w$]*/y;
const BLOCK_COMMENT = /\/\*.*?(?:\*\/|$)/y;

/** The language a path is written in, by its extension. */
export function languageOf(path: string): Language | undefined {
  return languages[/\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ''];
}

/**
 * Paints one line of code in the Platform editor's colors: keywords red, strings green, literals amber,
 * names cyan, defined names blue, comments muted. Line by line, so it never needs the rest of the file.
 */
export function highlight(line: string, path: string, theme: Theme, base: string = theme.text): string {
  const language = languageOf(path);
  if (!language) {
    if (/\.md$/i.test(path) && /^#{1,6} /.test(line))
      return paint(line, { color: theme.syntax.definition, bold: true });
    return paint(line, { color: base });
  }
  const colors = theme.syntax;
  let out = '';
  let plain = '';
  let defining = false;
  const flush = () => {
    out += paint(plain, { color: base });
    plain = '';
  };
  const emit = (value: string, role: Role) => {
    flush();
    out += paint(value, { color: colors[role] });
  };
  const at = (pattern: RegExp, index: number) => {
    pattern.lastIndex = index;
    return pattern.exec(line)?.[0];
  };
  for (let index = 0; index < line.length;) {
    const comment =
      (language.comment && at(language.comment, index)) || (language === script && at(BLOCK_COMMENT, index));
    if (comment) {
      emit(comment, 'comment');
      index += comment.length;
      continue;
    }
    const quoted = at(STRING, index);
    if (quoted) {
      // A JSON key reads as a name, its value as a string.
      const key = path.endsWith('.json') && /^\s*:/.test(line.slice(index + quoted.length));
      emit(quoted, key ? 'name' : 'string');
      index += quoted.length;
      continue;
    }
    const numeral = /[\d]/.test(line[index]!) && (index === 0 || !/[\w$]/.test(line[index - 1]!)) && at(NUMBER, index);
    if (numeral) {
      emit(numeral, 'literal');
      index += numeral.length;
      continue;
    }
    const word = (index === 0 || !/[\w$]/.test(line[index - 1]!)) && at(WORD, index);
    if (word) {
      const next = line.slice(index + word.length);
      if (defining) emit(word, 'definition');
      else if (language.keywords.has(word)) emit(word, 'keyword');
      else if (literals.has(word)) emit(word, 'literal');
      else if (/^\s*\(/.test(next) || line[index - 1] === '.') emit(word, 'name');
      else if (/^[A-Z]/.test(word)) emit(word, 'definition');
      else plain += word;
      defining = !defining && language.defines.has(word);
      index += word.length;
      continue;
    }
    const char = line[index]!;
    if (/[=<>!+\-*/%&|^~?:]/.test(char)) emit(char, 'keyword');
    else plain += char;
    if (!/\s/.test(char)) defining = false;
    index++;
  }
  flush();
  return out;
}
