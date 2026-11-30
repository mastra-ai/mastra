/** `msk-•••••••••de4f`: enough of a key to recognize it, none of it to use. A short prefix like `msk-` stays. */
export function maskSecret(value: string) {
  const prefix = keyPrefix(value);
  // Too short to keep a prefix and the last four and still hide something: hide it all.
  if (value.length <= prefix.length + 4 + 4) return '•'.repeat(value.length);
  return `${prefix}${'•'.repeat(9)}${value.slice(-4)}`;
}

/** `msk-` in `msk-3f9a…`: up to five characters before the first dash. */
function keyPrefix(value: string) {
  const dash = value.indexOf('-');
  if (dash <= 0 || dash > 5) return '';
  return value.slice(0, dash + 1);
}
