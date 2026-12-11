import type { Parent, PhrasingContent, Root, Text } from 'mdast';
import { decodeString } from 'micromark-util-decode-string';

const WIKILINK = /\[\[([^\]]+)\]\]/g;
/** `[[ref]]`, or a bare `type:value#path` address such as `docs:mastra#guides/memory` (never a URL or an email). */
const WIKILINK_OR_ADDRESS = /\[\[([^\]]+)\]\]|(?<![\w:/#@.-])([a-z][\w-]*:[\w.-]+#[\w./-]*[\w/])/g;

/** The hast property a `[[ref]]` carries on its `<span>`; react-markdown hands it to the `span` override. */
export const KNOWLEDGE_REF_PROPERTY = 'dataKnowledgeRef';
export const KNOWLEDGE_LABEL_PROPERTY = 'dataKnowledgeLabel';
/** Set to `'bare'` on a ref written without `[[ ]]`: it only looks like an address, so a host links it once the page resolves. */
export const KNOWLEDGE_BARE_PROPERTY = 'dataKnowledgeBare';
/** On a `[[a|b]]` link: its whole text, which wins over `ref` and `label` when a page answers to it. */
export const KNOWLEDGE_WHOLE_REF_PROPERTY = 'dataKnowledgeWholeRef';

/**
 * The parts of a `[[…]]` link's text. `\|` is a literal `|`. An unescaped `|` ends the ref and starts the label,
 * unless a page answers to the whole text (`whole`): a page saved with `|` in its key or name keeps its links.
 */
export function knowledgeLinkParts(raw: string): { ref: string; label?: string; whole?: string } {
  const separator = raw.search(/(?<!\\)\|/);
  const unescape = (text: string) => text.replace(/\\\|/g, '|');
  if (separator < 0) return { ref: unescape(raw).trim() };
  return {
    ref: unescape(raw.slice(0, separator)).trim(),
    label: unescape(raw.slice(separator + 1)),
    whole: unescape(raw).trim(),
  };
}

/**
 * A remark plugin that turns each `[[ref]]` in markdown prose into `<span data-knowledge-ref="ref">ref</span>`,
 * for a `span` override to draw as a page link. It only splits text nodes, so code, inline code and
 * existing links are left alone, and the ref stays text: nothing in a body becomes markup.
 */
export function remarkKnowledgeLinks() {
  return (tree: Root, file?: SourceFile) => {
    visit(tree, WIKILINK, sourceOf(file));
  };
}

/** `remarkKnowledgeLinks` for chat prose, where a model also writes a page's address bare. */
export function remarkKnowledgeChatLinks() {
  return (tree: Root, file?: SourceFile) => {
    visit(tree, WIKILINK_OR_ADDRESS, sourceOf(file));
  };
}

/** The markdown source unified hands a plugin as `file.value`. */
type SourceFile = { value?: unknown };

const sourceOf = (file: SourceFile | undefined) => (typeof file?.value === 'string' ? file.value : undefined);

/** Stands in for a `|` the markdown escaped as `\|`, which markdown parsing turns into a plain `|`. */
const ESCAPED_PIPE = '\uE000';

/**
 * The text node's value with each `|` the markdown source wrote as `\|` replaced by `ESCAPED_PIPE`, so
 * `[[a\|b]]` still names the page `a|b` after markdown has consumed the backslash. The node's source is decoded
 * the way markdown decodes it (backslash escapes and character references), remembering which characters came
 * from `\|`, and the value is matched to that decoding character by character. However the link and the text
 * around it are written (entities, escaped brackets, emoji), each `|` keeps its own source. Markdown only drops
 * blockquote markers and line indentation from a text node, so those are the only source characters skipped; if
 * the two still disagree, the value is left as markdown rendered it.
 */
function markEscapedPipes(node: Text, source: string | undefined): string {
  const { value } = node;
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (source === undefined || start === undefined || end === undefined) return value;
  const raw = source.slice(start, end);
  if (!raw.includes('\\|')) return value;
  const decoded = decodeSource(raw);
  let marked = '';
  let at = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    while (at < decoded.text.length && decoded.text[at] !== char && /[>\s]/.test(decoded.text[at] ?? '')) at++;
    if (decoded.text[at] !== char) return value;
    marked += decoded.escapedPipes.has(at) ? ESCAPED_PIPE : char;
    at++;
  }
  return marked;
}

const ASCII_PUNCTUATION = /^[!-/:-@[-`{-~]$/;
const CHARACTER_REFERENCE = /^&(?:#[xX][\da-fA-F]{1,6}|#\d{1,7}|[A-Za-z][A-Za-z\d]{1,31});/;

/** Markdown source decoded as markdown decodes text, with the positions of the `|`s written as `\|`. */
function decodeSource(raw: string): { text: string; escapedPipes: Set<number> } {
  let text = '';
  const escapedPipes = new Set<number>();
  for (let i = 0; i < raw.length;) {
    const next = raw.charAt(i + 1);
    if (raw[i] === '\\' && ASCII_PUNCTUATION.test(next)) {
      if (next === '|') escapedPipes.add(text.length);
      text += next;
      i += 2;
      continue;
    }
    const reference = raw[i] === '&' ? CHARACTER_REFERENCE.exec(raw.slice(i, i + 40))?.[0] : undefined;
    if (reference) {
      text += decodeString(reference);
      i += reference.length;
      continue;
    }
    text += raw[i];
    i++;
  }
  return { text, escapedPipes };
}

const restorePipes = (text: string) => text.replaceAll(ESCAPED_PIPE, '|');

function visit(node: Parent, pattern: RegExp, source: string | undefined) {
  if (node.type === 'link' || node.type === 'linkReference') return;
  const children: Parent['children'] = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type === 'text') {
      const split = splitText(child, pattern, source);
      if (split) {
        children.push(...split);
        changed = true;
        continue;
      }
    } else if ('children' in child) {
      visit(child, pattern, source);
    }
    children.push(child);
  }
  if (changed) node.children = children;
}

function splitText(node: Text, pattern: RegExp, source: string | undefined): PhrasingContent[] | null {
  const value = markEscapedPipes(node, source);
  const parts: PhrasingContent[] = [];
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    const raw = (match[1] ?? match[2] ?? '').replaceAll(ESCAPED_PIPE, '\\|');
    const { ref, label, whole } = knowledgeLinkParts(raw);
    const bare = match[1] === undefined;
    if (match.index > last) parts.push({ type: 'text', value: restorePipes(value.slice(last, match.index)) });
    parts.push({
      type: 'emphasis',
      data: {
        hName: 'span',
        hProperties: {
          [KNOWLEDGE_REF_PROPERTY]: ref,
          ...(label === undefined ? {} : { [KNOWLEDGE_LABEL_PROPERTY]: label }),
          ...(whole === undefined ? {} : { [KNOWLEDGE_WHOLE_REF_PROPERTY]: whole }),
          ...(bare ? { [KNOWLEDGE_BARE_PROPERTY]: 'bare' } : {}),
        },
      },
      children: [{ type: 'text', value: label ?? ref }],
    });
    last = match.index + match[0].length;
  }
  if (last === 0) return null;
  if (last < value.length) parts.push({ type: 'text', value: restorePipes(value.slice(last)) });
  return parts;
}

/**
 * A remark plugin that keeps the single line breaks of chat-like text: each line break inside a text node
 * becomes a `break`. It runs on the parsed tree, so code blocks, inline code and headings stay as written.
 */
export function remarkKeepLineBreaks() {
  return (tree: Root) => {
    keepBreaks(tree);
  };
}

function keepBreaks(node: Parent) {
  const children: Parent['children'] = [];
  for (const child of node.children) {
    if (child.type === 'text' && child.value.includes('\n')) {
      child.value.split('\n').forEach((value, index) => {
        if (index > 0) children.push({ type: 'break' });
        if (value) children.push({ type: 'text', value });
      });
      continue;
    }
    if ('children' in child) keepBreaks(child);
    children.push(child);
  }
  node.children = children;
}
