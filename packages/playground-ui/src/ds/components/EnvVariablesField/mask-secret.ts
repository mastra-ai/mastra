/** `msk-•••••••••de4f`: enough of a key to recognize it, none of it to use. */
export function maskSecret(value: string) {
  if (value.length <= 8) return '•'.repeat(value.length);
  const prefix = value.indexOf('-') > 0 && value.indexOf('-') < 6 ? value.slice(0, value.indexOf('-') + 1) : '';
  return `${prefix}${'•'.repeat(9)}${value.slice(-4)}`;
}
