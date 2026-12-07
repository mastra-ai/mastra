import { execFileSync } from 'node:child_process';

/** Finds `fd` (or Debian's `fdfind`), which @ file completion needs. */
export function detectFdPath(): string | null {
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  for (const bin of ['fd', 'fdfind']) {
    try {
      const resolved = execFileSync(whichCmd, [bin], { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] })
        .trim()
        .split(/\r?\n/)[0];
      if (resolved) return resolved;
    } catch {
      // not found, try next
    }
  }
  return null;
}
