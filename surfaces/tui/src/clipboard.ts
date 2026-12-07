import { execSync } from 'node:child_process';
import { readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatAttachment } from '@mastra/surface-engine';

/** Reads a PNG image from the system clipboard (macOS, X11 or Wayland), or null when there is none. */
export function readClipboardImage(): ChatAttachment | null {
  const data = process.platform === 'darwin' ? macPng() : process.platform === 'linux' ? linuxPng() : null;
  if (!data?.length) return null;
  return { data: data.toString('base64'), mediaType: 'image/png', filename: `clipboard-${Date.now()}.png` };
}

function macPng() {
  const file = join(tmpdir(), `mastra-clipboard-${Date.now()}.png`);
  const script = `set f to open for access POSIX file "${file}" with write permission
write (the clipboard as «class PNGf») to f
close access f`;
  try {
    execSync(`osascript -e '${script}'`, { timeout: 5000, stdio: 'pipe' });
    return readFileSync(file);
  } catch {
    return null;
  } finally {
    try {
      unlinkSync(file);
    } catch {}
  }
}

function linuxPng() {
  for (const [list, read] of [
    ['xclip -selection clipboard -target TARGETS -o', 'xclip -selection clipboard -target image/png -o'],
    ['wl-paste --list-types', 'wl-paste --type image/png'],
  ]) {
    try {
      if (!execSync(list!, { encoding: 'utf8', timeout: 3000, stdio: 'pipe' }).includes('image/png')) continue;
      return execSync(read!, { timeout: 5000, stdio: 'pipe', maxBuffer: 50 * 1024 * 1024 });
    } catch {}
  }
  return null;
}
