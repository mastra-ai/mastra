import { parse } from 'node-html-better-parser';
import { Document } from '../schema';
import type { HTMLChunkOptions } from '../types';

import { RecursiveCharacterTransformer } from './character';

interface ElementType {
  url: string;
  xpath?: string;
  content: string;
  metadata: Record<string, string>;
}

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'br',
  'caption',
  'center',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'legend',
  'li',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'search',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

interface HeadingSection {
  heading?: any;
  key?: string;
  content: string;
}

// Bare tag names are matched case-insensitively; any other CSS selector is used as given.
function normalizeSelector(selector: string): string {
  const trimmed = selector.trim();
  return /^[a-z][a-z0-9-]*$/i.test(trimmed) ? trimmed.toLowerCase() : selector;
}

// Walks the document in order: each element matched by a configured selector starts a new section,
// and all other text goes to the section of the nearest preceding match. Text before the first match
// is returned as a section without a heading. Returns no sections when nothing matches.
function splitByHeadings(html: string, headings: [string, string][]): HeadingSection[] {
  const root = parse(html);
  const keyByHeading = new Map<unknown, string>();
  for (const [selector, key] of headings) {
    for (const element of root.querySelectorAll(normalizeSelector(selector))) {
      if (!keyByHeading.has(element)) keyByHeading.set(element, key);
    }
  }
  if (keyByHeading.size === 0) return [];

  // A match that contains other matches is walked into, so nested matches still start their own sections.
  const containsHeading = new Set<unknown>();
  for (const element of keyByHeading.keys()) {
    for (let parent = (element as any).parentNode; parent; parent = parent.parentNode) {
      if (keyByHeading.has(parent)) containsHeading.add(parent);
    }
  }

  const sections: HeadingSection[] = [{ content: '' }];
  const walk = (node: any) => {
    if (node.nodeType === 3) {
      sections[sections.length - 1]!.content += node.text || '';
      return;
    }
    if (keyByHeading.has(node)) {
      sections.push({ heading: node, key: keyByHeading.get(node), content: '' });
      if (!containsHeading.has(node)) return;
    }
    const tagName = node.tagName?.toLowerCase();
    if (tagName === 'head') return;
    const isBlock = BLOCK_TAGS.has(tagName);
    if (isBlock) sections[sections.length - 1]!.content += ' ';
    for (const child of node.childNodes ?? []) walk(child);
    if (isBlock) sections[sections.length - 1]!.content += ' ';
  };
  walk(root);

  for (const section of sections) section.content = section.content.replace(/\s+/g, ' ').trim();
  return sections[0]!.content ? sections : sections.slice(1);
}

export class HTMLHeaderTransformer {
  private headersToSplitOn: [string, string][];
  private returnEachElement: boolean;

  constructor(options: HTMLChunkOptions & { headers: [string, string][] }) {
    this.returnEachElement = options.returnEachLine ?? false;
    this.headersToSplitOn = [...options.headers].sort();
  }

  splitText({ text }: { text: string }): Document[] {
    const elements: ElementType[] = splitByHeadings(text, this.headersToSplitOn).map(section => ({
      url: text,
      xpath: section.heading ? this.getXPath(section.heading) : undefined,
      content: section.content,
      metadata: section.heading ? { [section.key!]: section.heading.text || '' } : {},
    }));

    return this.returnEachElement
      ? elements.map(
          el =>
            new Document({
              text: el.content,
              metadata: { ...el.metadata, ...(el.xpath !== undefined && { xpath: el.xpath }) },
            }),
        )
      : this.aggregateElementsToChunks(elements);
  }

  private getXPath(element: any): string {
    if (!element) return '';

    const parts: string[] = [];
    let current = element;

    while (current && current.tagName) {
      let index = 1;
      const parent = current.parentNode;

      if (parent && parent.childNodes) {
        // Count preceding siblings with same tag
        for (const sibling of parent.childNodes) {
          if (sibling === current) break;
          if (sibling.tagName === current.tagName) {
            index++;
          }
        }
      }

      parts.unshift(`${current.tagName.toLowerCase()}[${index}]`);
      current = current.parentNode;
    }

    return '/' + parts.join('/');
  }

  private aggregateElementsToChunks(elements: ElementType[]): Document[] {
    const aggregatedChunks: ElementType[] = [];

    for (const element of elements) {
      if (
        aggregatedChunks.length > 0 &&
        JSON.stringify(aggregatedChunks[aggregatedChunks.length - 1]!.metadata) === JSON.stringify(element.metadata)
      ) {
        // If the last element has the same metadata, append content
        aggregatedChunks[aggregatedChunks.length - 1]!.content += '  \n' + element.content;
      } else {
        // Otherwise, add as new element
        aggregatedChunks.push({ ...element });
      }
    }

    return aggregatedChunks.map(
      chunk =>
        new Document({
          text: chunk.content,
          metadata: { ...chunk.metadata, ...(chunk.xpath !== undefined && { xpath: chunk.xpath }) },
        }),
    );
  }

  createDocuments(texts: string[], metadatas?: Record<string, any>[]): Document[] {
    const _metadatas = metadatas || Array(texts.length).fill({});
    const documents: Document[] = [];

    for (let i = 0; i < texts.length; i++) {
      const chunks = this.splitText({ text: texts[i]! });
      for (const chunk of chunks) {
        const metadata = { ...(_metadatas[i] || {}) };
        const chunkMetadata = chunk.metadata;

        if (chunkMetadata) {
          for (const [key, value] of Object.entries(chunkMetadata || {})) {
            if (value === '#TITLE#') {
              chunkMetadata[key] = metadata['Title'];
            }
          }
        }

        documents.push(
          new Document({
            text: chunk.text!,
            metadata: { ...metadata, ...chunkMetadata },
          }),
        );
      }
    }

    return documents;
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
}

export class HTMLSectionTransformer {
  private headersToSplitOn: [string, string][];
  private textSplitter: RecursiveCharacterTransformer;

  constructor(options: HTMLChunkOptions & { sections: [string, string][] }) {
    this.headersToSplitOn = options.sections;
    this.textSplitter = new RecursiveCharacterTransformer(options);
  }

  splitText(text: string): Document[] {
    return splitByHeadings(text, this.headersToSplitOn).map(
      section =>
        new Document({
          text: section.content,
          metadata: section.heading
            ? { [section.key!]: section.heading.text?.trim() || '', xpath: this.getXPath(section.heading) }
            : {},
        }),
    );
  }

  private getXPath(element: any): string {
    const parts: string[] = [];
    let current = element;

    while (current && current.nodeType === 1) {
      let index = 1;
      let sibling = current.previousSibling;

      while (sibling) {
        if (sibling.nodeType === 1 && sibling.tagName === current.tagName) {
          index++;
        }
        sibling = sibling.previousSibling;
      }

      if (current.tagName) {
        parts.unshift(`${current.tagName.toLowerCase()}[${index}]`);
      }
      current = current.parentNode;
    }

    return '/' + parts.join('/');
  }

  async splitDocuments(documents: Document[]): Promise<Document[]> {
    const texts: string[] = [];
    const metadatas: Record<string, any>[] = [];

    for (const doc of documents) {
      texts.push(doc.text);
      metadatas.push(doc.metadata);
    }
    const results = await this.createDocuments(texts, metadatas);

    return this.textSplitter.splitDocuments(results);
  }

  createDocuments(texts: string[], metadatas?: Record<string, any>[]): Document[] {
    const _metadatas = metadatas || Array(texts.length).fill({});
    const documents: Document[] = [];

    for (let i = 0; i < texts.length; i++) {
      const chunks = this.splitText(texts[i]!);
      for (const chunk of chunks) {
        const metadata = { ...(_metadatas[i] || {}) };

        const chunkMetadata = chunk.metadata;

        if (chunkMetadata) {
          for (const [key, value] of Object.entries(chunkMetadata || {})) {
            if (value === '#TITLE#') {
              chunkMetadata[key] = metadata['Title'];
            }
          }
        }

        documents.push(
          new Document({
            text: chunk.text!,
            metadata: { ...metadata, ...chunkMetadata },
          }),
        );
      }
    }

    return documents;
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
}
