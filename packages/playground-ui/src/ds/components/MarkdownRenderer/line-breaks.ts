import type { Parent, Root } from 'mdast';

/**
 * Turns each single newline of the prose into a line break. It reads the parsed tree, so code keeps its own lines.
 * A tag is prose here too: react-markdown shows raw HTML as text.
 */
export function remarkKeepLineBreaks() {
  return (tree: Root) => keepBreaks(tree);
}

function keepBreaks(node: Parent): void {
  node.children = node.children.flatMap((child): Parent['children'] => {
    if (child.type === 'text' || child.type === 'html') return brokenLines(child);
    if ('children' in child) keepBreaks(child);
    return [child];
  });
}

function brokenLines({ type, value }: { type: 'text' | 'html'; value: string }): Parent['children'] {
  return value
    .split('\n')
    .flatMap((line, index): Parent['children'] => [
      ...(index > 0 ? [{ type: 'break' } as const] : []),
      ...(line ? [{ type, value: line }] : []),
    ]);
}
