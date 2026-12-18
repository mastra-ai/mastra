import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { getAppDataDir } from '@mastra/code-sdk/utils/project';

export async function askWorkspaceTrust(
  projectRoot: string,
  sources: readonly string[],
  stdin: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
  stderr: NodeJS.WritableStream & { isTTY?: boolean } = process.stderr,
): Promise<boolean> {
  const root = realpathSync(projectRoot);
  const dir = join(getAppDataDir(), 'workspace-trust');
  const file = join(dir, `${createHash('sha256').update(root).digest('hex')}.json`);
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved?.root === root && typeof saved.trusted === 'boolean') return saved.trusted;
  } catch {
    // Missing or unreadable choices require a new decision.
  }

  if (!stdin.isTTY || !stderr.isTTY) return false;
  const input = createInterface({ input: stdin, output: stderr });
  try {
    stderr.write(
      `\nTrust workspace ${JSON.stringify(root)}?\nThis repository can run ${sources.join(', ')}.\n[y] Trust / [n] Don't trust (default): `,
    );
    for await (const line of input) {
      const trusted = /^(y|yes|trust)$/i.test(line.trim());
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file, JSON.stringify({ root, trusted }), { mode: 0o600 });
      } catch {
        stderr.write('Could not save workspace trust. This choice applies only to this session.\n');
      }
      return trusted;
    }
    return false;
  } finally {
    input.close();
  }
}
