/** Whether the CLI can prompt: both stdin and stdout are a terminal, and it isn't running in CI. */
export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI;
}
