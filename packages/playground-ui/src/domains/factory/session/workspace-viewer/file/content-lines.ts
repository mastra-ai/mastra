/** A file's lines. The break that ends the last one opens no line after it. */
export function contentLines(content: string): string[] {
  const lines = content.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines;
}
