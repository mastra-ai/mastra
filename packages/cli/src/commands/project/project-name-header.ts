/**
 * The `x-project-name` value for a deploy request, or undefined to leave the header out.
 * Header values must be printable ASCII here: Node rejects characters above U+00FF, and
 * control characters split headers. The header is informational for an existing project
 * (the platform keeps its stored name), so a name it can't carry is simply not sent.
 */
export function projectNameHeader(name: string | undefined): string | undefined {
  return name && /^[\x20-\x7e]+$/.test(name) ? name : undefined;
}
