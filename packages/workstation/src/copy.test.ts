import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const src = new URL('.', import.meta.url).pathname;

/** Product source: no tests, fixtures, demo or code vendored from Mastra Code. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'mastracode' ? [] : sources(path);
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|^test-|^demo\.ts$/.test(entry.name) ? [path] : [];
  });
}

interface Literal {
  at: string;
  text: string;
  /** The source on the literal's line before it, e.g. `title: `. */
  before: string;
}

/**
 * Every string literal in a TypeScript source, with its offset: quoted strings, and templates with
 * each `${…}` shown as `{}` and read for the literals inside it. Comments and regex literals are
 * skipped, so their quotes aren't taken for strings.
 */
function scan(text: string): { start: number; body: string }[] {
  const found: { start: number; body: string }[] = [];
  let i = 0;
  const quoted = (quote: string) => {
    const start = i++;
    let body = '';
    while (i < text.length && text[i] !== quote && text[i] !== '\n') {
      if (text[i] === '\\') body += text[i++];
      body += text[i++];
    }
    i++;
    found.push({ start, body });
  };
  const template = () => {
    const start = i++;
    let body = '';
    while (i < text.length && text[i] !== '`') {
      if (text[i] === '\\') {
        body += text.slice(i, i + 2);
        i += 2;
      } else if (text[i] === '$' && text[i + 1] === '{') {
        i += 2;
        body += '{}';
        code(true);
      } else body += text[i++];
    }
    i++;
    found.push({ start, body });
  };
  const code = (inside: boolean) => {
    let depth = 0;
    while (i < text.length) {
      const c = text[i]!;
      if (c === "'" || c === '"') quoted(c);
      else if (c === '`') template();
      else if (c === '/' && text[i + 1] === '/') i = text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i);
      else if (c === '/' && text[i + 1] === '*')
        i = text.indexOf('*/', i) < 0 ? text.length : text.indexOf('*/', i) + 2;
      else if (c === '/' && /[(,=:[!&|?{};]$|^$/.test(text.slice(0, i).trimEnd().slice(-1))) {
        // A regex literal: up to the closing slash outside a character class.
        let inClass = false;
        for (i++; i < text.length && text[i] !== '\n'; i++) {
          if (text[i] === '\\') i++;
          else if (text[i] === '[') inClass = true;
          else if (text[i] === ']') inClass = false;
          else if (text[i] === '/' && !inClass) break;
        }
        i++;
      } else {
        if (c === '{') depth++;
        if (c === '}' && depth-- === 0 && inside) {
          i++;
          return;
        }
        i++;
      }
    }
  };
  code(false);
  return found;
}

/**
 * The prose string literals in the product source: the labels, headers, hints, notices and states
 * the terminal shows. Shell scripts, imports and identifiers are left out.
 */
function literals(): Literal[] {
  const found: Literal[] = [];
  for (const file of sources(src)) {
    const text = readFileSync(file, 'utf8');
    for (const { start, body } of scan(text)) {
      const line = text.slice(0, start).split('\n').length;
      const before = text.slice(text.lastIndexOf('\n', start - 1) + 1, start);
      if (/^\s*(import|export .* from)\b|\bfrom\s*$|\bimport\(\s*$/.test(before)) continue;
      // Multi-line templates are shell scripts sent to a sandbox, not copy.
      if (body.includes('\n') || /\\n/.test(body)) continue;
      if (!/[A-Za-z]{2,}/.test(body) || !/\s/.test(body.trim())) continue;
      // Code fragments: shell, Vim expressions, URLs.
      if (/\$\(|&&|\|\||2>|;\s*then\b|\bfnameescape\b|^\s*-|^https?:/.test(body)) continue;
      found.push({ at: `${relative(src, file)}:${line}`, text: body, before });
    }
  }
  return found;
}

const strings = literals();

/** Each rule returns the offending literals as "file:line  text". */
function offending(test: (text: string) => boolean, allowed: string[] = []): string[] {
  return strings
    .filter(item => test(item.text) && !allowed.includes(item.text))
    .map(item => `${item.at}  ${item.text}`);
}

/** Proper nouns and key names that stay capitalized inside a sentence-case title. */
const PROPER =
  /^(Platform|Mastra|Code|Operator|Workstation|Neovim|Gateway|Ctrl|Esc|Enter|Tab|SSH|MCP|UTC|URL|ID|IANA|API|Slack|Linear|GitHub|Support|Publisher)$/;

describe('copy', () => {
  it('reads every prose string in the product source', () => {
    // A broken extractor would pass every rule below vacuously.
    expect(strings.length).toBeGreaterThan(600);
    expect(strings.map(item => item.text)).toContain('Keyboard help');
  });

  it('has no double spaces between words', () => {
    expect(offending(text => /\S {2,}\S/.test(text.trim()))).toEqual([]);
  });

  it('uses an ellipsis character, never three dots', () => {
    expect(offending(text => text.includes('...'))).toEqual([]);
  });

  it('speaks plainly: no please, sorry, oops, successfully, simply or exclamations', () => {
    expect(
      offending(
        text =>
          /\b(please|sorry|oops|whoops|successfully|simply|something went wrong|awesome)\b/i.test(text) ||
          /\w!(\s|$)/.test(text),
        // The client's own error prefix, matched when unwrapping it.
        ['HTTP error! status:'],
      ),
    ).toEqual([]);
  });

  it('names keys instead of telling the reader to press them', () => {
    expect(offending(text => /\bpress\b/i.test(text))).toEqual([]);
  });

  it('calls a conversation with an agent a thread', () => {
    expect(offending(text => /\bconversations?\b/i.test(text))).toEqual([]);
  });

  it('spells the glossary the same way everywhere', () => {
    expect(
      offending(text =>
        /\bneovim\b|\bNeoVim\b|\bmastra code\b|\bMastra code\b|\bthe platform\b|\boperator\b|\bOPERATOR\b|\bgateway key\b|\bWorkStation\b/.test(
          text,
        ),
      ),
    ).toEqual([]);
  });

  it('writes titles in sentence case', () => {
    const titles = strings.filter(item => /\b(title|label):\s*$|new (Dialog|Picker)\(\s*$/.test(item.before));
    expect(titles.length).toBeGreaterThan(10);
    const shouted = titles
      .filter(item =>
        item.text
          .replace(/^[^A-Za-z]*/, '')
          .split(/\s+/)
          .slice(1)
          .some(word => /^[A-Z][a-z]/.test(word) && !PROPER.test(word.replace(/[^A-Za-z]/g, ''))),
      )
      .map(item => `${item.at}  ${item.text}`);
    expect(shouted).toEqual([]);
  });
});
