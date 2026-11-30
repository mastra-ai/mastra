/** `msk-•••••••••de4f`: enough of a key to recognize it, none of it to use. A short prefix like `msk-` stays. */
export function maskSecret(value: string) {
  if (value.length <= 8) return '•'.repeat(value.length);
  return `${keyPrefix(value)}${'•'.repeat(9)}${value.slice(-4)}`;
}

/** `msk-` in `msk-3f9a…`: up to five characters before the first dash. */
function keyPrefix(value: string) {
  const dash = value.indexOf('-');
  if (dash <= 0 || dash > 5) return '';
  return value.slice(0, dash + 1);
}
